// @ts-check
// The engine's own check of spaces: what a request may reach on both agent sockets, and the same for jobs. The panel
// checks too; here it is assumed to be wrong.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { handleRequest, OPERATION_SCOPES, OPERATIONS } from "../lib/agent.js";
import { ADMIN_OPERATIONS } from "../lib/agent-admin.js";
import { registerApp, removeApp } from "../lib/app-admin.js";
import { readBackupState, writeBackupConfig } from "../lib/backup.js";
import { generateBackupKeys } from "../lib/backup-crypto.js";
import { updateDatabases } from "../lib/databases.js";
import { withAppLock } from "../lib/deploy.js";
import { updateFailures } from "../lib/failures.js";
import { writeDnsConfig } from "../lib/dns.js";
import { jobScope, listJobs, pruneJobs, readJob, runJob, startJob } from "../lib/jobs.js";
import { appPaths, createAppAccount, registeredAt, writeAppOrigin } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { allowDomain } from "../lib/space-domains.js";
import { createSpace, inSpace, spacePaths } from "../lib/spaces.js";
import { APP_PEM, fakeGithub, fakeInstallation, fakeRepo } from "./fixtures/github.js";
import { createTestEnv, fakeCloudflare, fakeSystem, nodeManifest, withStreams } from "./helpers.js";

const NOT_FOUND = { ok: false, code: "not-found", error: "aplikasi tidak ditemukan" };
const BUSY = { ok: false, error: "Server sedang mengerjakan hal lain; coba lagi nanti" };
const NO_CALLER = { ok: false, error: "pemanggil socket ini tidak dikenal" };
const KEY = "apps/toko/2026-12-21T20-00-03Z.tar.gz.spb";
const DATABASE_KEY = "databases/dtoko0001/2026-12-24T03-00-00Z.tar.gz.spb";
const STORAGE = { endpoint: "https://s3.example.com", bucket: "example-backup", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "rahasiaR2rahasiaR2xx" };

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

const offline = /** @type {typeof fetch} */ (async () => {
  throw new Error("no network");
});

/**
 * @param {Record<string, unknown>} request
 * @param {Parameters<typeof fakeSystem>[0]} [options]
 * @param {Partial<import("../lib/agent.js").AgentContext>} [extra]
 */
async function call(request, options, extra = {}) {
  const fake = fakeSystem(options);
  const ctx = { paths: env.paths, sys: fake.sys, healthTimeoutMs: 5_000, stableMs: 0, admin: true, fetch: offline, detectIp: async () => "203.0.113.10", ...extra };
  const response = /** @type {{ ok: boolean, data?: any, error?: string, code?: string }} */ (await handleRequest(request, ctx));
  return { response, fake };
}
/** @param {Record<string, unknown>} request @param {unknown} spaces */
const answer = async (request, spaces) => (await call({ ...request, spaces })).response;

/** @param {string} name */
const newSpace = async (name) => (await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name, limits: null })).id;

/** Deployed app. @param {string} name @param {string} [space] @param {Record<string, unknown>} [over] */
function addApp(name, space, over = {}) {
  createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, name, { space });
  const app = appPaths(env.paths, name);
  fs.mkdirSync(path.join(app.releases, "r1"));
  fs.writeFileSync(path.join(app.releases, "r1", "deploy.json"), JSON.stringify(nodeManifest(name, over)));
  fs.symlinkSync(path.join("releases", "r1"), app.current);
  const current = { release: "r1", sha: "abcdef1234", at: "2026-11-24T09:00:00.000Z" };
  fs.writeFileSync(app.state, JSON.stringify({ name, current, previous: null, history: [], space }));
}

/** @param {string} name @param {string} space */
function moveTo(name, space) {
  const file = appPaths(env.paths, name).registration;
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), space }));
}

/** App "words" in main, "toko" in a second space, "blog" in a third, and the panel. */
async function threeSpaces() {
  const [budi, sari] = [await newSpace("Budi"), await newSpace("Sari")];
  addApp("words", undefined, { domains: ["words.example.com"] });
  addApp("toko", budi, { domains: ["toko.example.net"], port: 4301 });
  addApp("blog", sari, { domains: ["blog.example.org"], port: 4302 });
  addApp("panel", undefined, { domains: [], port: 4303 });
  return { budi, sari };
}

/** Connects Cloudflare, storage and, with an id, a GitHub App. @param {string} space @param {string} apiToken @param {number} [appId] */
function connect(space, apiToken, appId) {
  const paths = spacePaths(env.paths, space);
  if (appId !== undefined) {
    const app = { id: appId, slug: `app-${appId}`, name: `App ${appId}`, owner: "contoh", ownerId: 9001, organization: false, url: `https://github.com/apps/app-${appId}`, privateKey: APP_PEM };
    fs.mkdirSync(path.dirname(paths.githubConfig), { recursive: true });
    fs.writeFileSync(paths.githubConfig, JSON.stringify(app), { mode: 0o600 });
  }
  writeDnsConfig(paths, { apiToken, originIp: "203.0.113.10" });
  writeBackupConfig(paths, { ...STORAGE, bucket: `bucket-${space}`, region: "auto", publicKey: generateBackupKeys().publicKey, includeEnv: true, retention: DEFAULT_RETENTION });
}

/** Every file below the test root with its content. @returns {Record<string, string>} */
const contents = () =>
  Object.fromEntries(
    fs
      .readdirSync(env.root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .map((file) => [file, fs.readFileSync(file, "latin1")]),
  );

/** Recorded job. @param {string} id @param {Record<string, unknown>} over */
function writeJob(id, over) {
  const dir = path.join(env.paths.jobs, id);
  fs.mkdirSync(dir, { recursive: true });
  const at = "2026-11-24T09:00:00.000Z";
  const record = { id, type: "app-exec", target: "words", actor: "budi", startedAt: at, finishedAt: at, status: "ok", error: null, args: { command: "ls" }, ...over };
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(record));
  fs.writeFileSync(path.join(dir, "log.0"), `output of ${record.target}\n`);
  return id;
}

/** @param {"app" | "space" | "server" | "move" | "any"} scope */
const operations = (scope) => Object.keys(OPERATION_SCOPES).filter((op) => /** @type {Record<string, string>} */ (OPERATION_SCOPES)[op] === scope);

/** Valid arguments of every operation on an app; a new operation needs a line here. @type {Record<string, Record<string, unknown>>} */
const APP_REQUESTS = {
  status: {},
  logs: {},
  restart: {},
  rollback: {},
  "env-keys": {},
  "env-set": { key: "A", value: "1" },
  "env-unset": { key: "A" },
  "env-set-many": { values: { A: "1" } },
  "app-rotate-key": {},
  "github-runs": {},
  "backup-list": {},
  "backup-header": { key: KEY },
  "app-certificates": {},
  "app-build": {},
};

/** Valid arguments of every operation on a space. @type {Record<string, Record<string, unknown>>} */
const SPACE_REQUESTS = {
  "app-register": { name: "baru" },
  "manifest-check": { manifest: nodeManifest("baru", { port: 4400 }) },
  "dns-status": {},
  "dns-setup": { token: "token-of-the-request", originIp: "203.0.113.10" },
  "dns-origin-plan": {},
  "dns-test": {},
  "dns-disconnect": {},
  "domain-mode": { domain: "baru.example.net", mode: "manual" },
  "domain-check": { domain: "toko.example.net" },
  "github-start": { owner: null, returnUrl: "https://panel.example.com/api/github/callback" },
  "github-finish": { code: "code", state: "state" },
  "github-status": {},
  "github-repos": {},
  "github-inspect": { repo: 1 },
  "github-disconnect": {},
  "backup-status": {},
  "backup-setup": { storage: STORAGE, publicKey: null },
  "backup-test": {},
  "backup-disconnect": {},
  "db-test": { connection: { url: "postgres://u:sandi@db.example.test/toko" } },
  "db-services": {},
  "db-list": {},
  "db-get": { id: "dtoko0001" },
  "db-name": { engine: "postgres", name: "toko" },
  "db-create": { engine: "postgres", name: "toko" },
  "db-connect": { name: "arsip", connection: { url: "postgres://u:sandi@db.example.test/toko" }, backup: false },
  "db-link": { id: "dtoko0001", app: "toko", variables: [{ name: "DATABASE_URL", part: "url" }] },
  "db-unlink": { id: "dtoko0001", app: "toko", keepValues: true },
  "db-update": { id: "dtoko0001", name: "toko lama" },
  "db-reveal": { id: "dtoko0001" },
  "db-forget": { id: "dtoko0001" },
  "db-backup-list": { id: "dtoko0001" },
  "db-backup-header": { id: "dtoko0001", key: DATABASE_KEY },
};

/** Connected, not linked. @param {string} space @param {string} id */
const addDatabase = (space, id) =>
  updateDatabases(inSpace({ paths: env.paths, sys: fakeSystem().sys }, space), (databases) => [
    ...databases,
    {
      id, name: "arsip", origin: "connected", backup: false, connectionLimit: null, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [], pending: null,
      connection: { engine: "postgres", host: "db.example.test", port: 5432, database: "arsip", user: "arsip", password: "sandi-arsip", tls: "verify", ca: null, options: "" },
    },
  ]);

const MARK = "PENANDA-BARIS-LOG";
/** A failed build, with a line of its log. @param {string} name */
const addFailure = (name) =>
  updateFailures({ paths: env.paths, sys: fakeSystem().sys }, name, () => {
    const run = { id: 7, attempt: 1, url: `https://github.com/contoh/${name}/actions/runs/7` };
    const at = new Date(Date.now() + 60_000).toISOString();
    return {
      build: { ...run, status: "failed", sha: "abcdef1234", title: null, startedAt: at },
      entries: [{ id: `f-${name}`, at, source: "github", sha: "abcdef1234", title: null, branch: "main", run, step: "Build", rule: "ssh-key-refused", values: {}, evidence: [`${MARK} ${name}`], count: 1 }],
    };
  });

describe("scope of every operation", () => {
  it("every operation has a scope; an operation without one makes this test fail", () => {
    assert.deepEqual(Object.keys(OPERATION_SCOPES).sort(), [...OPERATIONS, ...ADMIN_OPERATIONS].sort());
    for (const [op, scope] of Object.entries(OPERATION_SCOPES)) assert.ok(["app", "space", "server", "move", "any"].includes(scope), op);
    assert.deepEqual(operations("app").sort(), Object.keys(APP_REQUESTS).sort());
    assert.deepEqual(operations("space").sort(), Object.keys(SPACE_REQUESTS).sort());
    assert.deepEqual(operations("move"), ["space-move-plan"]); // space-admin.test.js
    assert.deepEqual(operations("any").sort(), ["db-health", "job-get", "job-list", "job-start", "job-stop", "list", "space-usage"]);
  });

  it("matrix: for every app operation, own space passes, another space and '*' get not-found", async () => {
    const { budi, sari } = await threeSpaces();
    for (const [op, args] of Object.entries(APP_REQUESTS)) {
      const request = { op, name: "toko", ...args };
      for (const spaces of [[sari], ["main"], ["main", "panel", sari], ["panel"], [], ["sunknown"], "*"]) {
        const before = contents();
        const { response, fake } = await call({ ...request, spaces });
        assert.deepEqual(response, NOT_FOUND, `${op} ${JSON.stringify(spaces)}`);
        assert.deepEqual([fake.calls, fake.logs], [[], []], op);
        assert.deepEqual(contents(), before, op);
      }
      for (const spaces of [[budi], ["main", budi]]) assert.notEqual((await answer(request, spaces)).code, "not-found", op);
      // An app that does not exist, a wrong name, and one of another space are answered the same.
      for (const name of ["hantu", "../words", undefined, 5]) assert.deepEqual(await answer({ ...request, name }, [budi]), NOT_FOUND, `${op} ${name}`);
    }
    for (const op of ["status", "logs", "restart", "env-keys", "env-set", "env-set-many", "app-rotate-key"]) {
      assert.equal((await answer({ op, name: "toko", ...APP_REQUESTS[op] }, [budi])).ok, true, op);
    }
  });

  it("an app operation uses the connections of the app's space, also when the caller has more spaces", async () => {
    const { budi, sari } = await threeSpaces();
    for (const space of ["main", budi, sari]) connect(space, `token-of-${space}`);
    for (const [name, space] of [["toko", budi], ["blog", sari], ["words", "main"], ["panel", "main"]]) {
      /** @type {string[]} */
      const buckets = [];
      const s3 = (/** @type {{ bucket: string }} */ { bucket }) => (buckets.push(bucket), /** @type {any} */ ({ listObjects: async () => [] }));
      const { response } = await call({ op: "backup-list", name, spaces: ["main", "panel", budi, sari] }, undefined, { s3 });
      assert.deepEqual([response.ok, buckets], [true, [`bucket-${space}`]], name);
    }
  });

  it("server operations need '*'", async () => {
    const { budi } = await threeSpaces();
    for (const op of operations("server")) {
      for (const spaces of [["main"], ["main", "panel"], [budi], []]) {
        const { response, fake } = await call({ op, spaces });
        assert.deepEqual(response, { ok: false, error: "operasi ini hanya untuk pengelola server" }, op);
        assert.deepEqual(fake.calls, [], op);
      }
    }
    for (const op of ["checks", "version", "runtime-list", "panel-doors", "space-list"]) assert.equal((await answer({ op }, "*")).ok, true, op);
  });

  it("the field spaces is '*' or a list of texts; anything else is refused", async () => {
    addApp("words");
    for (const spaces of [null, "main", "", 5, {}, [5], [null], ["main", null], { includes: 1 }]) {
      assert.deepEqual(await answer({ op: "list" }, spaces), { ok: false, error: 'spaces harus berupa daftar ruang atau "*"' }, JSON.stringify(spaces));
    }
  });
});

describe("spaces", () => {
  it("space operations need exactly one space and only touch that space's files", async () => {
    const { budi, sari } = await threeSpaces();
    const appIds = { main: 11, [budi]: 22, [sari]: 33 };
    for (const [space, appId] of Object.entries(appIds)) connect(space, `token-of-${space}`, appId);
    /** Ids of the GitHub Apps that signed a request. @type {Set<string>} */
    const signers = new Set();
    const github = /** @type {typeof fetch} */ (async (_url, init) => {
      const [, claims] = /^Bearer [^.]+\.([^.]+)\./.exec(new Headers(init?.headers).get("authorization") ?? "") ?? [];
      if (claims !== undefined) signers.add(JSON.parse(Buffer.from(claims, "base64url").toString("utf8")).iss);
      throw new Error("no network");
    });
    for (const [op, args] of Object.entries(SPACE_REQUESTS)) {
      for (const spaces of ["*", [], ["main", budi], ["panel"], ["sunknown"]]) {
        const before = contents();
        const { response, fake } = await call({ op, ...args, spaces });
        assert.equal(response.ok, false, `${op} ${JSON.stringify(spaces)}`);
        assert.deepEqual([fake.calls, fake.logs, contents()], [[], [], before], op);
      }
      // Reads the token and writes the files of its own space only.
      const before = contents();
      const cf = fakeCloudflare();
      /** @type {string[]} */
      const buckets = [];
      const s3 = (/** @type {{ bucket: string }} */ config) => {
        buckets.push(config.bucket);
        throw new Error("no storage");
      };
      await call({ op, ...args, spaces: [budi] }, undefined, { cloudflare: cf.factory, s3: /** @type {any} */ (s3), resolveDns: async () => [], fetch: github });
      assert.deepEqual(cf.tokens.filter((token) => ![`token-of-${budi}`, "token-of-the-request"].includes(token)), [], op);
      assert.deepEqual(buckets.filter((bucket) => ![`bucket-${budi}`, STORAGE.bucket].includes(bucket)), [], op);
      const after = contents();
      const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((file) => before[file] !== after[file]);
      const own = [env.paths.spacesDir, env.paths.spacesState].map((dir) => path.join(dir, budi));
      const shared = [env.paths.dnsModes, env.paths.dnsModeSpaces, env.paths.deployAuthorizedKeys, path.join(env.paths.apps, "baru")];
      assert.deepEqual(changed.filter((file) => ![...own, ...shared].some((prefix) => file.startsWith(prefix))), [], op);
      connect(budi, `token-of-${budi}`, appIds[budi]);
    }
    assert.deepEqual([...signers], ["22"], "GitHub is asked as the App of the space only");
  });

  it("a database of another space is answered like one that does not exist, in operations and in the job", async () => {
    const { budi, sari } = await threeSpaces();
    await addDatabase(budi, "dtoko0001");
    const { databases } = spacePaths(env.paths, budi);
    const before = fs.readFileSync(databases, "utf8");
    const removal = { op: "job-start", type: "db-remove", args: { id: "dtoko0001", name: "arsip", withoutBackup: true } };
    const id = "dtoko0001";
    const fileKey = Buffer.alloc(32, 7).toString("base64url");
    const jobs = [
      removal,
      { op: "job-start", type: "db-backup", args: { id } },
      { op: "job-start", type: "db-verify", args: { id, key: DATABASE_KEY }, fileKey },
      { op: "job-start", type: "db-restore", args: { id, key: DATABASE_KEY }, fileKey },
      { op: "job-start", type: "db-restore", args: { id, key: DATABASE_KEY, as: "baru" }, fileKey },
      { op: "job-start", type: "db-import", args: { id, upload: "0".repeat(32) } },
      { op: "job-start", type: "db-import", args: { id }, connection: { url: "postgresql://a:b@db.example.test/luar" } },
    ];
    for (const space of ["main", budi, sari]) connect(space, `token-of-${space}`);
    const requests = [...Object.entries(SPACE_REQUESTS).flatMap(([op, args]) => ("id" in args ? [{ op, ...args }] : [])), { op: "db-test", id }, ...jobs];
    assert.equal(requests.length, 16);
    for (const request of requests) {
      const args = "args" in request ? { args: { .../** @type {any} */ (request.args), id: "dhantu001" } } : { id: "dhantu001" };
      const unknown = await answer({ ...request, ...args }, [budi]);
      assert.equal(unknown.code, "not-found", `${request.op} ${"type" in request ? request.type : ""}`);
      for (const space of [sari, "main"]) assert.deepEqual(await answer(request, [space]), unknown, `${request.op} ${space}`);
      assert.equal(unknown.ok, false);
    }
    assert.deepEqual((await answer({ op: "db-list" }, [sari])).data, { databases: [] });
    // Nor by what the panel asks every hour.
    await updateDatabases(inSpace({ paths: env.paths, sys: fakeSystem().sys }, budi), ([database]) => [{ .../** @type {any} */ (database), backup: true }]);
    const health = async (/** @type {unknown} */ spaces) => (await answer({ op: "db-health" }, spaces)).data.backups.map((/** @type {any} */ item) => [item.space, item.id]);
    assert.deepEqual([await health([budi]), await health("*"), await health([sari, "main"]), await health([])], [[[budi, id]], [[budi, id]], [], []]);
    await updateDatabases(inSpace({ paths: env.paths, sys: fakeSystem().sys }, budi), ([database]) => [{ .../** @type {any} */ (database), backup: false }]);
    assert.equal(fs.readFileSync(databases, "utf8"), before);
    // An app of another space cannot be linked, and is not told apart from one that does not exist.
    const link = (/** @type {string} */ app) => answer({ op: "db-link", ...SPACE_REQUESTS["db-link"], app }, [budi]);
    assert.deepEqual(await link("blog"), await link("hantu"));
    assert.doesNotMatch(fs.readFileSync(appPaths(env.paths, "blog").env, "utf8"), /DATABASE_URL/);
    // db-limit works for managers only, in any space.
    assert.match(String((await answer({ op: "db-limit", id: "dtoko0001", limit: 5 }, "*")).error), /hanya untuk database yang dibuat Shiplite/);
    assert.equal((await answer(removal, [budi])).ok, true);
  });

  it("agent-admin.js reads no connection config outside the context of a space", () => {
    const source = fs.readFileSync(new URL("../lib/agent-admin.js", import.meta.url), "utf8").replace(/^\s*(?:\/\/|\/?\*).*$/gm, "");
    // Everything it imports from the modules that read the connections, except what takes no context.
    const readers = [...source.matchAll(/^import \{([^}]+)\} from "\.\/(?:backup|backup-admin|dns|dns-admin|github|github-admin|github-setup)\.js";$/gm)]
      .flatMap(([, names = ""]) => names.split(",").map((name) => name.trim()))
      .filter((name) => !["BackupError", "isIpv4", "listBackups"].includes(name));
    assert.ok(["readDnsConfig", "openStorage", "githubStatus"].every((name) => readers.includes(name)), String(readers));
    const body = source.replace(/^import .*$/gm, "");
    const calls = [...body.matchAll(new RegExp(`\\b(${readers.join("|")})\\b(.{0,12})`, "g"))];
    assert.ok(calls.length >= readers.length);
    for (const [text] of calls) assert.match(text, /^\w+\(ctx(?:\.paths)?[,)]/);
    // The paths of the connections are chosen in enterScope only.
    assert.doesNotMatch(body, /\b(?:spacePaths|inSpace|inSpaceOf|platformPaths|githubConfig|githubPending|dnsConfig|backupConfig|backupKept|backupState)\b/);
    // An operation without a space has ctx.paths of main, so it may not read any.
    const handlers = body.slice(body.indexOf("const HANDLERS"), body.indexOf("export const ADMIN_OPERATIONS")).split(/^ {2}(?="?[a-z][a-z-]*"?: )/m).slice(1);
    assert.equal(handlers.length, ADMIN_OPERATIONS.length);
    for (const handler of handlers) {
      const op = /^"?([a-z-]+)/.exec(handler)?.[1] ?? "";
      if (![...operations("app"), ...operations("space")].includes(op)) assert.doesNotMatch(handler, new RegExp(`\\b(?:${[...readers, "storedOriginIp", "originOf", "deployKey"].join("|")})\\b`), op);
    }
  });

  it("a new app belongs to the space of the request; a name of another space is only 'in use'", async () => {
    const { budi, sari } = await threeSpaces();
    assert.equal((await answer({ op: "app-register", name: "baru" }, [budi])).ok, true);
    assert.deepEqual((await answer({ op: "list" }, [budi])).data.map((/** @type {any} */ app) => [app.name, app.space]), [["baru", budi], ["toko", budi]]);
    assert.match(String((await answer({ op: "app-register", name: "baru" }, [budi])).error), /sudah terdaftar/);
    for (const spaces of [[sari], ["main"]]) {
      assert.deepEqual(await answer({ op: "app-register", name: "baru" }, spaces), { ok: false, error: "Nama ini sudah dipakai di server" });
      // Nor does checking a manifest give away the port of that app.
      const { port: _port, ...manifest } = nodeManifest("toko");
      assert.deepEqual(await answer({ op: "manifest-check", manifest }, spaces), { ok: true, data: { problems: ["Nama ini sudah dipakai di server"], port: null, runtime: null } });
    }
    const rotated = await answer({ op: "app-rotate-key", name: "baru" }, [budi]);
    assert.match(String(rotated.data.privateKey), /PRIVATE KEY/);
  });

  it("manifest-check tells the panel's port to main only", async () => {
    const { budi } = await threeSpaces();
    const { port: _port, ...manifest } = nodeManifest("panel");
    assert.deepEqual(await answer({ op: "manifest-check", manifest }, [budi]), { ok: true, data: { problems: ["Nama ini sudah dipakai di server"], port: null, runtime: null } });
    assert.equal((await answer({ op: "manifest-check", manifest }, ["main"])).data.port, 4303);
  });

  it("without the time of registration the log of an app is closed, except in main", async () => {
    const { budi } = await threeSpaces();
    const line = JSON.stringify({ MESSAGE: "line of an earlier app", __REALTIME_TIMESTAMP: "1795514401000000" });
    const run = (/** @type {string} */ cmd) => (cmd === "journalctl" ? { status: 0, stdout: `${line}\n`, stderr: "" } : undefined);
    for (const createdAt of [undefined, "yesterday", null]) {
      for (const [name, space, count] of /** @type {[string, string, number][]} */ ([["toko", budi, 0], ["words", "main", 1]])) {
        const file = appPaths(env.paths, name).registration;
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), created_at: createdAt }));
        const { response, fake } = await call({ op: "logs", name, spaces: [space] }, { runHook: run });
        assert.deepEqual([response.ok, response.data.length], [true, count], `${name} ${createdAt}`);
        assert.equal(fake.calls.filter((c) => c.startsWith("journalctl")).length, count);
      }
    }
  });

  it("an app that went to another space while the operation waited for its lock is left alone", async () => {
    const { budi, sari } = await threeSpaces();
    const { sys } = fakeSystem();
    /** The app is busy; before the first retry it belongs to `space`. @param {string} space */
    const busyUntilIn = (space) => {
      let release = () => {};
      const held = withAppLock({ paths: env.paths, sys }, "toko", "env", 0, () => new Promise((resolve) => (release = () => resolve(undefined))));
      const sleep = async () => {
        moveTo("toko", space);
        release();
        await held;
      };
      return { ...sys, sleep };
    };
    for (const request of [{ op: "restart" }, { op: "env-set", key: "A", value: "1" }]) {
      const before = fs.existsSync(appPaths(env.paths, "toko").env);
      const { response } = await call({ ...request, name: "toko", spaces: [budi] }, undefined, { sys: busyUntilIn(sari) });
      assert.deepEqual(response, { ok: false, error: 'aplikasi "toko" belum terdaftar' }, request.op);
      assert.equal(fs.existsSync(appPaths(env.paths, "toko").env), before);
      assert.equal((await call({ ...request, name: "toko", spaces: [sari] }, undefined, { sys: busyUntilIn(sari) })).response.ok, true, request.op);
      moveTo("toko", budi);
    }
    // The same for a job.
    const { id } = await startJob({ paths: env.paths, sys }, { type: "app-remove", target: "toko", space: budi, actor: "budi", args: { purge: true } });
    assert.equal((await runJob({ paths: env.paths, sys: busyUntilIn(sari) }, id)).error, 'aplikasi "toko" belum terdaftar');
    assert.ok(fs.existsSync(appPaths(env.paths, "toko").current));
  });

  it("the answers about connections list the apps of that space only", async () => {
    const { budi } = await threeSpaces();
    for (const space of ["main", budi]) connect(space, `token-of-${space}`);
    const zones = [{ id: "z1", name: "example.com", status: "active" }, { id: "z2", name: "example.net", status: "active" }];
    const extra = { cloudflare: fakeCloudflare({ zones }).factory };
    for (const [space, app, others] of /** @type {[string, string, RegExp][]} */ ([
      [budi, "toko", /words|blog|"panel"/],
      ["main", "words", /toko|blog/],
    ])) {
      const backup = (await call({ op: "backup-status", spaces: [space] })).response;
      assert.equal(backup.data.bucket, `bucket-${space}`);
      assert.ok(backup.data.apps.some((/** @type {any} */ item) => item.name === app));
      const dns = (await call({ op: "dns-status", spaces: [space] }, undefined, extra)).response;
      assert.deepEqual(dns.data.zones.flatMap((/** @type {any} */ zone) => zone.domains.map((/** @type {any} */ item) => item.app)), [app]);
      for (const response of [backup, dns]) assert.doesNotMatch(JSON.stringify(response), others);
    }
  });

  it("github-repos does not name the app of another space that uses a repository", async () => {
    const { budi } = await threeSpaces();
    const github = fakeGithub({ now: () => new Date("2026-11-24T10:00:00.000Z"), installations: [fakeInstallation([fakeRepo(7, "contoh/words"), fakeRepo(8, "contoh/toko"), fakeRepo(9, "contoh/baru")])] });
    const extra = { fetch: github.fetch };
    const returnUrl = "https://panel.example.com/github/callback";
    const { state } = (await call({ op: "github-start", owner: null, returnUrl, spaces: [budi] }, undefined, extra)).response.data;
    const finish = await call({ op: "github-finish", code: github.newCode(), state, spaces: [budi] }, undefined, extra);
    assert.equal(finish.response.error, undefined);
    writeAppOrigin(env.paths, "words", { repo: { id: 7, fullName: "contoh/words" } });
    writeAppOrigin(env.paths, "toko", { repo: { id: 8, fullName: "contoh/toko" } });
    const { response } = await call({ op: "github-repos", spaces: [budi] }, undefined, extra);
    assert.deepEqual(response.data.map((/** @type {any} */ repo) => [repo.id, repo.apps]).sort(), [[7, []], [8, ["toko"]], [9, []]]);
    assert.equal((await call({ op: "github-status", spaces: ["main"] }, undefined, extra)).response.data.state, "none");
  });

  it("list with '*' covers every space and names each app's space; space-list has only name, status, domains, memory and movePending", async () => {
    const { budi, sari } = await threeSpaces();
    connect(budi, "token-of-budi");
    const all = (await answer({ op: "list" }, "*")).data;
    assert.deepEqual(all.map((/** @type {any} */ app) => [app.name, app.space]), [["blog", sari], ["panel", "panel"], ["toko", budi], ["words", "main"]]);
    // Backup information comes from the storage of the app's own space.
    assert.deepEqual(all.map((/** @type {any} */ app) => app.backup !== null), [false, false, true, false]);
    assert.ok(all.every((/** @type {any} */ app) => app.current !== null && app.unit.active === "active"));

    const names = async (/** @type {unknown} */ spaces) => (await answer({ op: "list" }, spaces)).data.map((/** @type {any} */ app) => app.name);
    assert.deepEqual(await names([budi]), ["toko"]);
    assert.deepEqual(await names(["main", "panel"]), ["panel", "words"]);
    assert.deepEqual(await names(["main"]), ["words"]);
    assert.deepEqual(await names([]), []);

    const spaces = (await answer({ op: "space-list" }, "*")).data;
    assert.deepEqual(spaces.map((/** @type {any} */ space) => [space.id, space.name, space.frozen, space.limits]), [["main", "Utama", false, null], [budi, "Budi", false, null], [sari, "Sari", false, null]]);
    assert.deepEqual(spaces[1].apps, [{ name: "toko", status: "active", domains: ["toko.example.net"], memory: 52428800, movePending: false }]);
    assert.deepEqual(spaces.flatMap((/** @type {any} */ space) => space.apps.map((/** @type {any} */ app) => app.name)), ["words", "toko", "blog"]);
  });

  it("space-list has the allowed domains of each space, and the oldest of the latest backups of its apps", async () => {
    const { budi, sari } = await threeSpaces();
    const context = { paths: env.paths, sys: fakeSystem().sys };
    await allowDomain(context, "boleh.example.com", budi);
    const listed = async () => (await answer({ op: "space-list" }, "*")).data.map((/** @type {any} */ space) => [space.id, space.allowedDomains, space.lastBackup]);
    assert.deepEqual(await listed(), [["main", [], null], [budi, ["boleh.example.com"], null], [sari, [], null]]);

    createAppAccount(context, "kedai", { space: budi });
    const [older, newer] = ["2026-12-20T20:00:00.000Z", "2026-12-22T20:00:00.000Z"];
    const store = (/** @type {Record<string, object>} */ apps) => {
      const { backupState } = spacePaths(env.paths, budi);
      fs.mkdirSync(path.dirname(backupState), { recursive: true });
      fs.writeFileSync(backupState, JSON.stringify({ lastRun: null, apps }));
    };
    store({ toko: { lastSuccessAt: newer } });
    assert.equal((await listed())[1][2], null, "kedai has none");
    store({ toko: { lastSuccessAt: newer }, kedai: { lastSuccessAt: older }, dihapus: { lastSuccessAt: "2026-01-01T00:00:00.000Z" } });
    assert.equal((await listed())[1][2], older);
    store({ toko: { lastSuccessAt: older }, kedai: { lastSuccessAt: newer } });
    assert.equal((await listed())[1][2], older);
    // A database made here is lost with its space like an app; one of somebody else only counts when it is backed up.
    const own = { paths: spacePaths(env.paths, budi), sys: context.sys };
    const connection = { engine: "postgres", host: "127.0.0.1", port: 5432, database: "toko", user: "u_aaaabbbbcccc", password: "x", tls: "off", ca: null, options: "" };
    const database = { id: "dtoko0001", name: "toko", origin: "created", connection, backup: true, connectionLimit: 15, createdAt: newer, links: [], previous: [], pending: null };
    const outside = { ...database, id: "dluar0001", name: "luar", origin: "connected", backup: false, connectionLimit: null };
    await updateDatabases(own, () => /** @type {any} */ ([database, outside]));
    assert.equal((await listed())[1][2], null, "the database has none");
    const oldest = "2026-12-19T20:00:00.000Z";
    const state = JSON.parse(fs.readFileSync(own.paths.backupState, "utf8"));
    fs.writeFileSync(own.paths.backupState, JSON.stringify({ ...state, databases: { dtoko0001: { lastSuccessAt: oldest } } }));
    assert.equal((await listed())[1][2], oldest);
    await createSpace(context, { name: "Kosong", limits: null });
    assert.equal((await listed()).at(-1)[2], null, "without apps there is nothing to tell");
    // Members do not get them, of their own space neither.
    for (const spaces of [[budi], ["main", "panel"]]) assert.equal((await answer({ op: "space-list" }, spaces)).ok, false);
  });

  it("an app whose space cannot be determined opens for nobody; only '*' still sees that it exists", async () => {
    const { budi } = await threeSpaces();
    fs.writeFileSync(appPaths(env.paths, "toko").registration, JSON.stringify({ name: "toko", space: "sgone1" }));
    for (const spaces of [[budi], ["main", "panel"], ["sgone1"], "*"]) assert.deepEqual(await answer({ op: "status", name: "toko" }, spaces), NOT_FOUND);
    const { fake } = await call({ op: "status", name: "toko", spaces: [budi] });
    assert.match(fake.logs.join("\n"), /ruang aplikasi "toko" tidak dapat ditentukan/);
    assert.deepEqual((await answer({ op: "list" }, [budi])).data, []);
    const seen = (await answer({ op: "list" }, "*")).data.find((/** @type {any} */ app) => app.name === "toko");
    assert.deepEqual([seen.space, seen.backup], [null, null]);
    assert.ok(!JSON.stringify((await answer({ op: "space-list" }, "*")).data).includes("toko"));
    fs.writeFileSync(env.paths.spaces, "{broken");
    assert.match(String((await answer({ op: "status", name: "words" }, ["main"])).error), /daftar ruang rusak/);
  });

  it("a request without spaces works only while main is the only space", async () => {
    addApp("words");
    addApp("panel", undefined, { domains: [], port: 4303 });
    for (const request of [{ op: "list" }, { op: "status", name: "words" }, { op: "status", name: "panel" }, { op: "backup-status" }, { op: "version" }, { op: "job-list" }]) {
      assert.equal((await call(request)).response.ok, true, request.op);
    }
    assert.deepEqual((await call({ op: "status", name: "hantu" })).response, { ok: false, error: "aplikasi tidak terdaftar" });
    await newSpace("Budi");
    for (const op of Object.keys(OPERATION_SCOPES)) {
      const { response, fake } = await call({ op, name: "words" });
      assert.deepEqual(response, { ok: false, error: "permintaan harus menyebut ruangnya" }, op);
      assert.deepEqual(fake.calls, [], op);
    }
  });

  it("the panel app is reachable only when spaces contains 'panel'; '*' opens no app, the panel included", async () => {
    const { budi } = await threeSpaces();
    for (const op of ["status", "logs", "env-keys"]) {
      assert.equal((await answer({ op, name: "panel" }, ["main", "panel"])).ok, true, op);
      for (const spaces of [["main"], [budi], "*"]) assert.deepEqual(await answer({ op, name: "panel" }, spaces), NOT_FOUND, op);
    }
  });
});

describe("explained failures", () => {
  it("a member of another space gets nothing of them; list has them without the evidence", async () => {
    const { budi, sari } = await threeSpaces();
    await addFailure("toko");
    for (const spaces of [[sari], ["main", "panel"], "*"]) {
      for (const op of ["app-build", "status"]) assert.deepEqual(await answer({ op, name: "toko" }, spaces), NOT_FOUND, `${op} ${spaces}`);
    }
    assert.doesNotMatch(JSON.stringify(await answer({ op: "list" }, [sari])), /f-toko|"title":"Server menolak/);

    const build = (await answer({ op: "app-build", name: "toko" }, [budi])).data;
    assert.deepEqual([build.failure.id, build.failure.evidence, build.build.status], ["f-toko", [`${MARK} toko`], "failed"]);
    for (const spaces of [[budi], "*"]) {
      const { data } = await answer({ op: "list" }, spaces);
      const toko = data.find((/** @type {any} */ app) => app.name === "toko");
      assert.deepEqual([toko.failure.id, toko.build.id, "evidence" in toko.failure], ["f-toko", 7, false]);
      assert.doesNotMatch(JSON.stringify(data), new RegExp(MARK));
    }
    // What a manager sees of other spaces.
    assert.doesNotMatch(JSON.stringify(await answer({ op: "space-list" }, "*")), /f-toko|failure|PENANDA/);
  });
});

describe("agent.sock", () => {
  const UIDS = { 990: "app-toko", 991: "app-words", 992: "app-panel", 993: "app-gone", 1000: "budi", 0: "root" };
  let members = "app-panel,app-toko,app-words";
  const getent = {
    runHook: (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
      if (cmd !== "getent") return undefined;
      if (args[0] === "group") return { status: 0, stdout: `${args[1]}:x:995:${members}\n`, stderr: "" };
      const user = /** @type {Record<string, string>} */ (UIDS)[String(args[1])];
      return user === undefined ? { status: 2, stdout: "", stderr: "" } : { status: 0, stdout: `${user}:x:${args[1]}:${args[1]}::/nonexistent:/usr/sbin/nologin\n`, stderr: "" };
    },
  };
  /** @param {string | undefined} peer @param {Record<string, unknown>} request */
  const ask = async (peer, request) => (await call(request, getent, { admin: false, peer })).response;

  it("agent.sock: the caller's space comes from the uid in SHIPLITE_PEER; an unknown uid is refused", async () => {
    const { budi } = await threeSpaces();
    // What the request says about spaces does not count.
    for (const spaces of [undefined, "*", ["main", "panel"], [budi]]) {
      const apps = await ask("1111-505526-990", { op: "list", spaces });
      assert.deepEqual(apps.data.map((/** @type {any} */ app) => app.name), ["toko"], JSON.stringify(spaces));
      assert.equal((await ask("1111-505526-990", { op: "restart", name: "toko", spaces })).ok, true);
      for (const name of ["words", "blog", "panel", "hantu"]) assert.deepEqual(await ask("1111-505526-990", { op: "status", name, spaces }), NOT_FOUND, name);
      assert.equal((await ask("1111-505526-990", { op: "panel-ip", open: true, spaces })).error, "operasi ini hanya untuk pengelola server");
    }
    assert.deepEqual((await ask("7-12-505526-991", { op: "list" })).data.map((/** @type {any} */ app) => app.name), ["words"], "newer systemd adds the socket cookie");
    for (const peer of ["1-2-993", "1-2-1000", "1-2-0", "1-2-4242", "1-unknown", "990", "", "1-2-990x", "%i"]) {
      assert.deepEqual(await ask(peer, { op: "list" }), NO_CALLER, peer);
    }
    // An older unit does not pass the caller on.
    assert.deepEqual(await ask(undefined, { op: "list", spaces: "*" }), { ok: false, error: "permintaan harus menyebut ruangnya" });
  });

  it("never has failure, failures or build, also not for the panel's user", async () => {
    const { budi } = await threeSpaces();
    await addFailure("toko");
    for (const [peer, spaces] of [["1-2-990", undefined], ["1-2-992", [budi]]]) {
      for (const request of [{ op: "list", spaces }, { op: "status", name: "toko", spaces }]) {
        const response = await ask(String(peer), request);
        assert.equal(response.ok, true);
        const [app] = [response.data].flat();
        assert.equal(app.name, "toko");
        for (const field of ["failure", "failures", "build"]) assert.equal(field in app, false, `${request.op} ${field}`);
        assert.doesNotMatch(JSON.stringify(response), /PENANDA|f-toko/);
      }
      for (const op of ["app-build", "builds-watch"]) assert.deepEqual(await ask(String(peer), { op, name: "toko", spaces }), { ok: false, error: "operasi tidak dikenal" });
    }
  });

  it("agent-access that was taken away ends at once, also for a process that still has the group", async () => {
    await threeSpaces();
    const all = members;
    try {
      members = "app-panel,app-words";
      assert.deepEqual(await ask("1-2-990", { op: "list" }), NO_CALLER);
      assert.equal((await ask("1-2-991", { op: "list" })).ok, true);
    } finally {
      members = all;
    }
  });

  it("the panel's user is held to the spaces it names, as on its own socket", async () => {
    const { budi } = await threeSpaces();
    assert.equal((await ask("1-2-992", { op: "status", name: "toko", spaces: [budi] })).ok, true);
    assert.deepEqual(await ask("1-2-992", { op: "status", name: "toko", spaces: ["main", "panel"] }), NOT_FOUND);
    assert.equal((await ask("1-2-992", { op: "list" })).ok, false);
  });

  it("with only the main space an app with agent-access can do what it could in 0.5", async () => {
    addApp("words");
    addApp("panel", undefined, { domains: [], port: 4303 });
    assert.equal((await ask("1-2-991", { op: "list" })).data.length, 2);
    assert.equal((await ask("1-2-991", { op: "panel-doors" })).ok, true);
    assert.deepEqual(await ask("1-2-1000", { op: "list" }), NO_CALLER);
  });

  it("the unit passes the caller on", () => {
    for (const unit of ["shiplite-agent@.service", "shiplite-admin@.service"]) {
      assert.match(fs.readFileSync(new URL(`../systemd/${unit}`, import.meta.url), "utf8"), /^Environment=SHIPLITE_PEER=%i$/m);
    }
    assert.match(fs.readFileSync(new URL("../bin/shiplite-agent", import.meta.url), "utf8"), /process\.env\.SHIPLITE_PEER/);
  });
});

describe("jobs", () => {
  /** @param {string} name @param {unknown} spaces @param {string} [command] */
  const exec = (name, spaces, command = "ls") => answer({ op: "job-start", type: "app-exec", name, args: { command } }, spaces);

  it("the scope of job-start comes from the job type", async () => {
    const { budi, sari } = await threeSpaces();
    /** @type {[import("../lib/jobs.js").JobType, unknown, string][]} */
    const scopes = [
      ["app-remove", "toko", "app"],
      ["app-remove", undefined, "app"],
      ["github-setup", "toko", "app"],
      ["app-exec", "toko", "app"],
      ["backup-verify", "toko", "app"],
      ["backup-restore", "toko", "app"],
      ["backup-now", "toko", "app"],
      ["dns-sync", "toko", "app"],
      ["backup-now", undefined, "space"],
      ["dns-sync", null, "space"],
      ["dns-origin", undefined, "space"],
      ["runtime-add", undefined, "server"],
      ["runtime-update", undefined, "server"],
      ["runtime-remove", undefined, "server"],
      ["db-install", undefined, "server"],
      ["db-uninstall", undefined, "server"],
      ["db-tools", undefined, "space"],
    ];
    for (const [type, name, scope] of scopes) {
      assert.equal(jobScope(type, name), scope, type);
      const wrong = { app: [[sari], "*", ["main", "panel"]], space: ["*", [], [budi, sari], ["panel"]], server: [[budi], ["main", "panel"]] }[scope] ?? [];
      for (const spaces of wrong) {
        const { response, fake } = await call({ op: "job-start", type, name, args: {}, spaces });
        assert.equal(response.ok, false, `${type} ${JSON.stringify(spaces)}`);
        if (scope === "app") assert.deepEqual(response, NOT_FOUND, type);
        assert.deepEqual(fake.calls, []);
      }
    }
    const record = async (/** @type {Record<string, unknown>} */ request, /** @type {unknown} */ spaces) => {
      const { data, error } = await answer({ op: "job-start", args: {}, ...request }, spaces);
      assert.equal(error, undefined);
      const { space } = JSON.parse(fs.readFileSync(path.join(env.paths.jobs, data.id, "job.json"), "utf8"));
      assert.equal(data.space, space);
      fs.rmSync(env.paths.jobs, { recursive: true });
      return space;
    };
    assert.equal(await record({ type: "backup-now", name: "toko" }, ["main", budi]), budi);
    assert.equal(await record({ type: "backup-now", name: "panel" }, ["main", "panel"]), "panel");
    assert.equal(await record({ type: "dns-sync" }, [sari]), sari);
    assert.equal(await record({ type: "runtime-add", args: { lang: "go" } }, "*"), null);
  });

  it("a job that changes the panel app is refused by name only for who can reach the panel", async () => {
    const { budi } = await threeSpaces();
    for (const type of ["app-remove", "app-exec", "backup-restore", "github-setup"]) {
      const request = { op: "job-start", type, name: "panel", args: {} };
      for (const spaces of [[budi], ["main"], "*"]) assert.deepEqual(await answer(request, spaces), NOT_FOUND, type);
      assert.match(String((await answer(request, ["main", "panel"])).error), /diurus oleh Shiplite/, type);
    }
  });

  it("jobs of another space are absent from job-list and not-found in job-get and job-stop", async () => {
    const { budi, sari } = await threeSpaces();
    const now = { status: "running", startedAt: "2026-11-24T09:59:59.000Z", finishedAt: null };
    const ids = {
      budi: writeJob("20261124090001-aaaaaa", { target: "toko", space: budi, ...now }),
      sari: writeJob("20261124090002-aaaaaa", { target: "blog", space: sari, ...now }),
      main: writeJob("20261124090003-aaaaaa", { ...now }), // from 0.5
      panel: writeJob("20261124090004-aaaaaa", { type: "backup-verify", target: "panel" }), // from 0.5
      server: writeJob("20261124090005-aaaaaa", { type: "runtime-add", target: "Go" }), // from 0.5
      broken: writeJob("20261124090006-aaaaaa", { target: "toko", space: 5 }),
    };
    /** @type {[unknown, (keyof typeof ids)[]][]} */
    const views = [[[budi], ["budi"]], [[sari], ["sari"]], [["main"], ["main"]], [["main", "panel"], ["main", "panel"]], [[budi, sari], ["budi", "sari"]], ["*", ["server"]], [[], []]];
    for (const [spaces, visible] of views) {
      const label = JSON.stringify(spaces);
      const list = (await answer({ op: "job-list" }, spaces)).data;
      assert.deepEqual(list.map((/** @type {any} */ job) => job.id).sort(), visible.map((key) => ids[key]).sort(), label);
      for (const [key, id] of Object.entries(ids)) {
        const seen = visible.includes(/** @type {keyof typeof ids} */ (key));
        const get = await answer({ op: "job-get", id }, spaces);
        if (seen) assert.match(get.data.text, /output of/);
        else assert.deepEqual(get, NOT_FOUND, `${label} ${key}`);
        if (seen) continue;
        const { response, fake } = await call({ op: "job-stop", id, spaces });
        assert.deepEqual(response, NOT_FOUND, `${label} ${key}`);
        assert.ok(!fake.calls.some((c) => c.startsWith("systemctl stop")));
        assert.equal(fs.existsSync(path.join(env.paths.jobs, id, "stop")), false);
      }
    }
    for (const id of ["20261124090009-aaaaaa", "../x", undefined]) assert.deepEqual(await answer({ op: "job-get", id }, [budi]).then((r) => r.ok), false);
    assert.deepEqual(await answer({ op: "job-get", id: "20261124090009-aaaaaa" }, [budi]), NOT_FOUND);
    assert.equal((await answer({ op: "job-stop", id: ids.budi }, [budi])).ok, true);
  });

  it("app-exec runs next to a backup and next to another space's command; a second one in the same space is refused", async () => {
    const { budi, sari } = await threeSpaces();
    addApp("kedai", budi, { port: 4304 });
    const ok = async (/** @type {Promise<{ ok: boolean, error?: string }>} */ result) => assert.equal((await result).error, undefined);
    await ok(answer({ op: "job-start", type: "backup-now", name: "toko" }, [budi]));
    await ok(exec("toko", [budi]));
    await ok(exec("blog", [sari]));
    for (const name of ["toko", "kedai"]) assert.deepEqual(await exec(name, [budi]), { ok: false, error: "Pekerjaan lain sedang berjalan: app-exec toko" });
    await ok(exec("words", ["main"]));
    fs.rmSync(env.paths.jobs, { recursive: true });
    // The other way round: a command holds up nobody else's work.
    await ok(exec("toko", [budi]));
    await ok(answer({ op: "job-start", type: "backup-now", name: "toko" }, [budi]));
    // Two starts at the same moment.
    fs.rmSync(env.paths.jobs, { recursive: true });
    const both = await Promise.all([exec("toko", [budi]), exec("kedai", [budi])]);
    assert.deepEqual(both.map((r) => r.ok).sort(), [false, true]);
  });

  it("a command does not run beside a job that changes the same app, in either order", async () => {
    const { budi } = await threeSpaces();
    addApp("kedai", budi, { port: 4304 });
    const remove = (/** @type {string} */ name) => answer({ op: "job-start", type: "app-remove", name, args: { purge: false } }, [budi]);
    assert.equal((await remove("toko")).ok, true);
    assert.deepEqual(await exec("toko", [budi]), { ok: false, error: "Pekerjaan lain sedang berjalan: app-remove toko" });
    assert.equal((await exec("kedai", [budi])).ok, true);
    fs.rmSync(env.paths.jobs, { recursive: true });
    assert.equal((await exec("toko", [budi])).ok, true);
    assert.deepEqual(await remove("toko"), { ok: false, error: "Pekerjaan lain sedang berjalan: app-exec toko" });
    assert.equal((await remove("kedai")).ok, true);
  });

  it("while main is the only space every job waits for every other one, as in 0.5", async () => {
    addApp("words");
    const requests = [
      { type: "app-exec", name: "words", args: { command: "ls" } },
      { type: "backup-now" },
      { type: "backup-now", name: "words" },
      ...["runtime-add", "runtime-update", "runtime-remove"].map((type) => ({ type, args: { lang: "node", version: "24" } })),
    ];
    for (const spaces of [undefined, ["main"]]) {
      for (const first of requests) {
        for (const second of requests) {
          const start = (/** @type {Record<string, unknown>} */ request) => {
            const reach = spaces === undefined ? {} : { spaces: String(request.type).startsWith("runtime-") ? "*" : spaces };
            return call({ op: "job-start", ...request, ...reach });
          };
          assert.equal((await start(first)).response.error, undefined);
          const { response } = await start(second);
          assert.match(String(response.error), spaces === undefined ? /^Pekerjaan lain sedang berjalan: / : /sedang berjalan|sedang mengerjakan/, `${first.type} ${second.type}`);
          fs.rmSync(env.paths.jobs, { recursive: true });
        }
      }
    }
  });

  it("with several spaces a command runs beside installing a runtime, never beside updating or removing one", async () => {
    const { budi } = await threeSpaces();
    const runtime = (/** @type {string} */ type) => answer({ op: "job-start", type, args: { lang: "node", version: "24" } }, "*");
    for (const type of ["runtime-add", "runtime-update", "runtime-remove"]) {
      const expected = type === "runtime-add" ? undefined : BUSY.error;
      assert.equal((await runtime(type)).error, undefined);
      assert.equal((await exec("toko", [budi])).error, expected, type);
      fs.rmSync(env.paths.jobs, { recursive: true });
      assert.equal((await exec("toko", [budi])).error, undefined);
      assert.equal((await runtime(type)).error, expected, type);
      fs.rmSync(env.paths.jobs, { recursive: true });
    }
  });

  it("the history of one space does not push out that of another; server jobs have their own", async () => {
    const { budi, sari } = await threeSpaces();
    let n = 0;
    const add = (/** @type {Record<string, unknown>} */ over) => writeJob(`${20261124090000 + (n += 1)}-aaaaaa`, over);
    const old = [add({ target: "blog", space: sari }), add({}), add({ type: "runtime-add", target: "Go", space: null })];
    const ids = Array.from({ length: 55 }, () => add({ target: "toko", space: budi }));
    pruneJobs({ paths: env.paths, sys: fakeSystem().sys });
    assert.deepEqual(fs.readdirSync(env.paths.jobs).sort(), [...old, ...ids.slice(5)].sort());
  });

  it("a backup of the panel app works and keeps the results of main's other apps", async () => {
    const over = { shared: ["data"], backup: ["data"] };
    addApp("words", undefined, over);
    addApp("panel", undefined, { ...over, domains: [], port: 4303 });
    for (const name of ["words", "panel"]) {
      const { shared } = appPaths(env.paths, name);
      fs.mkdirSync(path.join(shared, "data"));
      fs.writeFileSync(path.join(shared, "data", "a.txt"), name);
    }
    connect("main", "token-of-main");
    /** @type {string[]} */
    const uploads = [];
    const s3 = () => /** @type {any} */ (withStreams({ putObject: async (/** @type {string} */ key) => void uploads.push(key.split("/")[1] ?? ""), listObjects: async () => [] }));
    const ctx = { paths: env.paths, sys: fakeSystem().sys, s3 };
    const backup = async (/** @type {string | null} */ target) => {
      const done = await runJob(ctx, (await startJob(ctx, { type: "backup-now", target, actor: "budi" })).id);
      assert.equal(done.status, "ok", readJob(ctx, done.id).text);
      return done.space;
    };
    for (const alone of [true, false]) {
      if (!alone) await newSpace("Budi");
      uploads.length = 0;
      await backup("words");
      const { words } = readBackupState(env.paths).apps;
      assert.equal(await backup("panel"), "panel");
      assert.deepEqual(uploads, ["words", "panel"]);
      const { apps } = readBackupState(env.paths);
      assert.deepEqual([Object.keys(apps).sort(), apps.words, apps.panel?.ok], [["panel", "words"], words, true]);
    }
  });

  it("a heavy job refused because of another space does not name that app or its type", async () => {
    const { budi, sari } = await threeSpaces();
    const backup = (/** @type {string} */ name, /** @type {unknown} */ spaces) => answer({ op: "job-start", type: "backup-now", name }, spaces);
    assert.equal((await backup("toko", [budi])).ok, true);
    assert.deepEqual(await backup("blog", [sari]), BUSY);
    assert.deepEqual(await backup("words", ["main", "panel"]), BUSY);
    assert.deepEqual(await answer({ op: "job-start", type: "runtime-add", args: { lang: "go" } }, "*"), BUSY);
    assert.deepEqual(await backup("toko", [budi]), { ok: false, error: "Pekerjaan lain sedang berjalan: backup-now toko" });
    fs.rmSync(env.paths.jobs, { recursive: true });
    assert.equal((await answer({ op: "job-start", type: "runtime-add", args: { lang: "go" } }, "*")).ok, true);
    assert.deepEqual(await backup("words", ["main", "panel"]), BUSY);
  });

  it("disconnecting waits only for jobs that use the credentials of that space", async () => {
    const { budi, sari } = await threeSpaces();
    for (const space of ["main", budi, sari]) connect(space, `token-of-${space}`);
    const now = { status: "running", startedAt: "2026-11-24T09:59:59.000Z", finishedAt: null };
    writeJob("20261124090001-aaaaaa", { type: "backup-verify", target: "panel", space: "panel", ...now });
    writeJob("20261124090002-aaaaaa", { type: "dns-sync", target: null, space: budi, ...now });
    assert.deepEqual(await answer({ op: "backup-disconnect" }, ["main"]), BUSY, "the panel app uses main's storage");
    assert.deepEqual(await answer({ op: "dns-disconnect" }, [budi]), { ok: false, error: "Pekerjaan lain sedang berjalan: dns-sync" });
    assert.equal((await answer({ op: "backup-disconnect" }, [budi])).ok, true);
    assert.equal((await answer({ op: "dns-disconnect" }, [sari])).ok, true);
  });

  it("the runner works with the connections and the apps of the job's space only", async () => {
    const { budi, sari } = await threeSpaces();
    for (const space of ["main", budi, sari]) connect(space, `token-of-${space}`);
    const over = { shared: ["data"], backup: ["data"] };
    for (const [name, port] of /** @type {[string, number][]} */ ([["words", 4300], ["toko", 4301], ["blog", 4302]])) {
      const app = appPaths(env.paths, name);
      fs.writeFileSync(path.join(app.releases, "r1", "deploy.json"), JSON.stringify(nodeManifest(name, { ...over, port, domains: [`${name}.example.com`] })));
      fs.mkdirSync(path.join(app.shared, "data"));
      fs.writeFileSync(path.join(app.shared, "data", "a.txt"), name);
    }
    /** @type {[string, string][]} */
    const uploads = [];
    const s3 = (/** @type {{ bucket: string }} */ { bucket }) =>
      /** @type {any} */ (withStreams({ putObject: async (/** @type {string} */ key) => void uploads.push([bucket, /(?:^|\/)apps\/([^/]+)\//.exec(key)?.[1] ?? ""]), listObjects: async () => [] }));
    const cf = fakeCloudflare();
    const ctx = { paths: env.paths, sys: fakeSystem().sys, s3, cloudflare: cf.factory };
    const run = async (/** @type {Parameters<typeof startJob>[1]} */ request) => {
      const done = await runJob(ctx, (await startJob(ctx, request)).id);
      return [done.status, readJob(ctx, done.id).text];
    };
    // The panel app is backed up with main, as before.
    for (const [space, ...apps] of [[budi, "toko"], ["main", "panel", "words"]]) {
      uploads.length = 0;
      const [status, log] = await run({ type: "backup-now", target: null, space, actor: "budi" });
      assert.deepEqual([status, uploads], ["ok", apps.map((app) => [`bucket-${space}`, app])], log);
    }
    cf.tokens.length = 0;
    const [status, log] = await run({ type: "dns-sync", target: null, space: budi, actor: "budi" });
    assert.equal(status, "ok", log);
    assert.deepEqual([...new Set(cf.tokens)], [`token-of-${budi}`]);
    assert.doesNotMatch(String(log), /words|blog|panel/);
    assert.ok(cf.records.some((r) => r.name === "toko.example.com") && !cf.records.some((r) => r.name === "blog.example.com"));
  });

  it("a job whose app was registered by another space since is not carried out", async () => {
    const { budi, sari } = await threeSpaces();
    const ctx = { paths: env.paths, sys: fakeSystem().sys, stream: async () => assert.fail("must not run") };
    const { id } = await startJob(ctx, { type: "app-exec", target: "toko", space: budi, actor: "budi", args: { command: "ls" } });
    await removeApp(ctx, "toko", { purge: true });
    addApp("toko", sari);
    assert.equal((await runJob(ctx, id)).error, 'aplikasi "toko" belum terdaftar');
    await assert.rejects(startJob(ctx, { type: "app-exec", target: "toko", space: budi, actor: "budi", args: { command: "ls" } }), /belum terdaftar/);
    // A record whose space is unusable never becomes a job of main.
    for (const space of [null, 5, "sgone1"]) {
      const broken = writeJob("20261124090001-aaaaaa", { type: "backup-now", target: null, args: {}, space, status: "running", finishedAt: null });
      assert.equal((await runJob(ctx, broken)).error, "ruang tidak ditemukan");
    }
  });

  it("starting a command clears failed units of ended commands, never those of a running one", async () => {
    const { budi } = await threeSpaces();
    writeJob("20261124090001-aaaaaa", { status: "failed" });
    writeJob("20261124090002-aaaaaa", { status: "running", finishedAt: null, startedAt: "2026-11-24T09:59:59.000Z" });
    const fake = fakeSystem();
    const ctx = { paths: env.paths, sys: fake.sys, stream: async () => 0 };
    const { id } = await startJob(ctx, { type: "app-exec", target: "toko", space: budi, actor: "budi", args: { command: "ls" } });
    assert.equal((await runJob(ctx, id)).status, "ok");
    assert.deepEqual(fake.calls.filter((c) => c.includes("reset-failed")), ["systemctl reset-failed shiplite-exec-20261124090001-aaaaaa"]);
  });

  it("job-get and exec logs of a removed app are not-found for a new owner of the same name", async () => {
    const { budi, sari } = await threeSpaces();
    const ctx = { paths: env.paths, sys: fakeSystem().sys, stream: async (/** @type {any} */ _c, /** @type {any} */ _a, /** @type {(data: Buffer) => void} */ onData) => (onData(Buffer.from("secret output\n")), 0) };
    const { id } = await startJob(ctx, { type: "app-exec", target: "toko", space: budi, actor: "budi", args: { command: "ls" } });
    await runJob(ctx, id);
    await removeApp(ctx, "toko", { purge: true });
    await registerApp(ctx, "toko", { space: sari });
    assert.deepEqual(await answer({ op: "job-get", id }, [sari]), NOT_FOUND);
    assert.deepEqual((await answer({ op: "job-list" }, [sari])).data, []);
    assert.deepEqual(listJobs(ctx, [sari]), []);
    // The old owner still sees what happened to their app.
    assert.match((await answer({ op: "job-get", id }, [budi])).data.text, /secret output/);

    // The journal of the unit is kept under its name, so it is read from the registration on.
    const { fake } = await call({ op: "logs", name: "toko", spaces: [sari] });
    const since = (registeredAt(env.paths, "toko") / 1000).toFixed(3);
    assert.deepEqual(fake.calls.filter((c) => c.startsWith("journalctl")), [`journalctl -u app@toko.service -n 200 --no-pager -o json --since=@${since}`]);
  });
});
