// @ts-check
// GitHub connection: API client (lib/github.js), the user's GitHub App (lib/github-admin.js), and its agent operations.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { inspect } from "node:util";
import { handleRequest } from "../lib/agent.js";
import { maskSecrets } from "../lib/agent-admin.js";
import { runNamedChecks } from "../lib/doctor.js";
import { createGithub, GithubError } from "../lib/github.js";
import { appName, disconnectGithub, finishGithub, githubStatus, listRepos, startGithub, withInstallationToken, withRepoToken } from "../lib/github-admin.js";
import { createAppAccount, writeAppOrigin } from "../lib/registry.js";
import { answer, APP_PEM, fakeGithub, fakeInstallation, fakeRepo, SIGNATURE } from "./fixtures/github.js";
import { createTestEnv, fakeSystem, holdLock } from "./helpers.js";

const RETURN_URL = "https://panel.example.com/github/callback";
const HOUR = 3_600_000;
const APP = { name: "Shiplite uji ab12", url: "https://github.com/apps/shiplite-uji-ab12", owner: "contoh" };
const REFUSED = /tidak dikenal, sudah dipakai, atau sudah kedaluwarsa/;

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {ReturnType<typeof fakeGithub>} */
let github;
/** @type {ReturnType<typeof fakeSystem>} */
let fake;
/** Clock of the server and GitHub, ms. */
let clock = 0;
/** @type {import("../lib/github-admin.js").GithubContext & { admin: true }} */
let ctx;

beforeEach(() => {
  env = createTestEnv();
  clock = Date.parse("2026-12-22T10:00:00.000Z");
  const now = () => new Date(clock);
  github = fakeGithub({ now });
  fake = fakeSystem();
  ctx = { paths: env.paths, sys: { ...fake.sys, now }, fetch: github.fetch, hostname: "vps-uji.example.com", admin: true };
});
afterEach(() => env.cleanup());

const read = (/** @type {string} */ file) => fs.readFileSync(file, "utf8");
/** @param {Record<string, unknown>} request @param {Record<string, unknown>} [over] */
const call = async (request, over = {}) => /** @type {{ ok: boolean, data?: any, error?: string }} */ (await handleRequest(request, { ...ctx, ...over }));

/** Connect from start to finish. */
async function connect() {
  const { login, type } = github.app.owner;
  const { state } = await startGithub(ctx, { owner: type === "Organization" ? login : null, returnUrl: RETURN_URL });
  const code = github.newCode();
  return { state, code, status: await finishGithub(ctx, { code, state }) };
}

/** The error thrown by fn. @param {() => unknown} fn @returns {Promise<any>} */
async function failure(fn) {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new assert.AssertionError({ message: "seharusnya gagal" });
}

describe("starting a connection", () => {
  it("manifest: not public, no hook_attributes, exactly six permissions; name ≤ 34 characters", async () => {
    const { action, manifest, state, expiresAt } = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    const { name, ...rest } = manifest;
    assert.match(name, /^Shiplite vps-uji [0-9a-f]{4}$/);
    assert.deepEqual(rest, {
      url: "https://github.com/dodi345/shiplite",
      redirect_url: RETURN_URL,
      public: false,
      default_permissions: { contents: "write", workflows: "write", secrets: "write", pull_requests: "write", actions: "read", metadata: "read" },
    });
    assert.equal(action, `https://github.com/settings/apps/new?state=${state}`);
    assert.match(state, /^[\w-]{43}$/);
    assert.equal(expiresAt, new Date(clock + HOUR).toISOString());
    assert.deepEqual(github.requests, []);

    const long = appName("server-dengan-nama-yang-sangat-panjang.example.com", "ab12");
    assert.equal(long, "Shiplite server-dengan-nama-y ab12");
    assert.equal(long.length, 34);
    assert.equal(appName("nama_aneh<é>.x", "ab12"), "Shiplite nama-aneh ab12");
    assert.equal(appName("abcdefghijklmnopqrs-tuv", "ab12"), "Shiplite abcdefghijklmnopqrs ab12");
    for (const empty of ["", "...", "漢字"]) assert.equal(appName(empty, "ab12"), "Shiplite server ab12");
  });

  it("organisation: its form address; a name that is not an account name is refused", async () => {
    const { action, state } = await startGithub(ctx, { owner: "Contoh-Org", returnUrl: RETURN_URL });
    assert.equal(action, `https://github.com/organizations/Contoh-Org/settings/apps/new?state=${state}`);
    for (const owner of ["", "a/b", "../x", "-a", "a-", "a--b", "a b", "a?x=1", "a".repeat(40), 5, {}, "a\n"]) {
      await assert.rejects(startGithub(ctx, { owner, returnUrl: RETURN_URL }), /akun atau organisasi/, String(owner));
    }
  });

  it("returnUrl must be https, or http://localhost and http://127.0.0.1", async () => {
    for (const returnUrl of [RETURN_URL, "https://203.0.113.10/github/callback", "http://localhost:4600/github/callback", "http://127.0.0.1:4600/github/callback"]) {
      assert.equal((await startGithub(ctx, { owner: null, returnUrl })).manifest.redirect_url, returnUrl);
    }
    for (const returnUrl of [
      "http://panel.example.com/github/callback",
      "http://localhost.example.com/",
      "http://127.0.0.1.example.com/",
      "http://127.0.0.2/",
      "javascript:alert(1)",
      "ftp://localhost/",
      "https://a:b@panel.example.com/",
      "https://panel.example.com/?a=1",
      "https://panel.example.com/#a",
      `https://panel.example.com/${"a".repeat(600)}`,
      "/github/callback",
      "",
      null,
      5,
    ]) {
      await assert.rejects(startGithub(ctx, { owner: null, returnUrl }), /returnUrl/, String(returnUrl));
    }
  });
});

describe("state", () => {
  it("only the hash is stored; wrong, expired after one hour, and second use are refused", async () => {
    const { state } = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    const file = env.paths.githubPending;
    assert.ok(!read(file).includes(state));
    assert.ok(read(file).includes(crypto.createHash("sha256").update(state).digest("hex")));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const pending = read(file);
    const code = github.newCode();

    // A wrong or malformed state does not use up the waiting one.
    for (const wrong of ["x".repeat(43), state.slice(0, -1), `${state}a`, state.toUpperCase(), "", null, 5, [state], { state }]) {
      await assert.rejects(finishGithub(ctx, { code, state: wrong }), REFUSED, String(wrong));
      assert.equal(read(file), pending);
    }
    for (const wrong of ["", "pendek", "a/../../b".repeat(3), `${code}\n`, "a".repeat(300), null, 5]) {
      await assert.rejects(finishGithub(ctx, { code: wrong, state }), /kode dari GitHub/, String(wrong));
      assert.equal(read(file), pending);
    }
    assert.deepEqual(github.requests, []);

    assert.equal((await finishGithub(ctx, { code, state })).state, "not-installed");
    assert.ok(!fs.existsSync(file));
    await assert.rejects(finishGithub(ctx, { code: github.newCode(), state }), REFUSED);

    await disconnectGithub(ctx);
    const late = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    clock += HOUR;
    const before = github.requests.length;
    await assert.rejects(finishGithub(ctx, { code, state: late.state }), REFUSED);
    assert.equal(github.requests.length, before);
  });

  it("two github-start: only the last state is valid", async () => {
    const first = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    const second = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    const code = github.newCode();
    await assert.rejects(finishGithub(ctx, { code, state: first.state }), REFUSED);
    assert.equal((await finishGithub(ctx, { code, state: second.state })).state, "not-installed");
  });

  it("two concurrent github-start: exactly one is valid, no leftover files", async () => {
    const both = await Promise.all([1, 2].map(() => startGithub(ctx, { owner: null, returnUrl: RETURN_URL })));
    const results = [];
    for (const { state } of both) results.push(await finishGithub(ctx, { code: github.newCode(), state }).then(() => true, () => false));
    assert.equal(results.filter(Boolean).length, 1);
    assert.deepEqual(fs.readdirSync(path.dirname(env.paths.githubPending)).filter((name) => name.startsWith("github")), []);
  });

  it("two concurrent github-finish with the same state: only one reaches GitHub", async () => {
    const { state } = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    const results = await Promise.allSettled([1, 2].map(() => finishGithub(ctx, { code: github.newCode(), state })));
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(github.requests.filter((r) => r.path.startsWith("/app-manifests/")).length, 1);
  });

  /** A github-finish held at GitHub until `release` is called. @param {string} state @param {string} name its App's name */
  async function slowFinish(state, name) {
    const { promise: arrived, resolve: arrive } = Promise.withResolvers();
    const { promise: held, resolve: release } = Promise.withResolvers();
    const slow = /** @type {typeof fetch} */ (async (url, init) => {
      const response = await github.fetch(url, init);
      if (!String(url).includes("/app-manifests/")) return response;
      arrive(undefined);
      await held;
      return answer(201, { ...(await response.json()), name });
    });
    const finished = failure(() => finishGithub({ ...ctx, fetch: slow }, { code: github.newCode(), state }));
    await Promise.race([arrived, finished]); // failed early: do not wait forever
    return { finished, release };
  }

  it("disconnected while github-finish waits for GitHub: the key is not written afterwards", async () => {
    const { state } = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    const { finished, release } = await slowFinish(state, "Shiplite lambat");
    await disconnectGithub(ctx);
    release(undefined);
    const { message } = await finished;
    assert.match(message, /dibatalkan/);
    assert.match(message, /"Shiplite lambat" sudah dibuat.*dapat dihapus di https:\/\/github\.com\/settings\/apps\/shiplite-uji-ab12\/advanced$/);
    assert.ok(!fs.existsSync(env.paths.githubConfig));
    assert.equal((await githubStatus(ctx)).state, "none");
  });

  it("restarted while github-finish waits for GitHub: the new connection is not overwritten or cancelled", async () => {
    const first = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    const slow = await slowFinish(first.state, "Shiplite lambat");
    const second = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    // The old one finishes first, before the new one is used.
    slow.release(undefined);
    assert.match((await slow.finished).message, /dibatalkan/);
    assert.ok(!fs.existsSync(env.paths.githubConfig));
    const slower = await slowFinish(second.state, "Shiplite lambat");
    const third = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    // The new one finishes first.
    assert.equal((await finishGithub(ctx, { code: github.newCode(), state: third.state })).app?.name, APP.name);
    const saved = read(env.paths.githubConfig);
    slower.release(undefined);
    assert.match((await slower.finished).message, /dibatalkan/);
    assert.equal(read(env.paths.githubConfig), saved);
    assert.ok(!fs.existsSync(env.paths.githubPending));
  });

  it("state used, then the process dies: cannot be reused, gone after one hour, and does not block a new one", async () => {
    const { state } = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    github.hook = () => { throw new TypeError("fetch failed"); };
    await failure(() => finishGithub(ctx, { code: github.newCode(), state }));
    github.hook = () => undefined;
    await assert.rejects(finishGithub(ctx, { code: github.newCode(), state }), REFUSED);
    assert.ok(fs.existsSync(env.paths.githubPending));
    clock += HOUR;
    await assert.rejects(finishGithub(ctx, { code: github.newCode(), state }), REFUSED);
    assert.ok(!fs.existsSync(env.paths.githubPending));
    assert.equal((await connect()).status.state, "not-installed");
  });

  it("a symlink in place of the state is not followed; broken content counts as none", async () => {
    const target = path.join(env.root, "korban");
    fs.writeFileSync(target, "asli");
    fs.mkdirSync(path.dirname(env.paths.githubPending), { recursive: true });
    fs.symlinkSync(target, env.paths.githubPending);
    fs.symlinkSync(target, `${env.paths.githubPending}.tmp`);
    const { state } = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    assert.equal(read(target), "asli");
    assert.ok(fs.lstatSync(env.paths.githubPending).isFile());

    const pending = read(env.paths.githubPending);
    fs.writeFileSync(target, pending);
    fs.rmSync(env.paths.githubPending);
    fs.symlinkSync(target, env.paths.githubPending);
    await assert.rejects(finishGithub(ctx, { code: github.newCode(), state }), REFUSED);
    fs.rmSync(env.paths.githubPending);
    for (const text of ["", "{", "null", "[]", '{"hash":5}', '{"hash":"ab","expiresAt":9e15}', JSON.stringify({ ...JSON.parse(pending), expiresAt: "2099" })]) {
      fs.writeFileSync(env.paths.githubPending, text);
      await assert.rejects(finishGithub(ctx, { code: github.newCode(), state }), REFUSED, text);
    }
    assert.deepEqual(github.requests, []);
  });

  it("another change in progress: refused with a reason, the state stays", async () => {
    const { state } = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    const release = holdLock(env.paths.githubLock, "github");
    await assert.rejects(finishGithub(ctx, { code: github.newCode(), state }), /sedang diubah proses lain/);
    release();
    assert.equal((await finishGithub(ctx, { code: github.newCode(), state })).state, "not-installed");
  });
});

describe("one App at a time", () => {
  const evil = { id: 777, slug: "app-lain", name: "Shiplite lain" };

  it("github-start is refused while an App is connected; the connection stays", async () => {
    await connect();
    const saved = read(env.paths.githubConfig);
    await assert.rejects(startGithub(ctx, { owner: null, returnUrl: RETURN_URL }), /sudah terhubung.*"Shiplite uji ab12".*[Pp]utuskan/s);
    assert.ok(!fs.existsSync(env.paths.githubPending));
    assert.equal(read(env.paths.githubConfig), saved);
    // A broken file could hide a connection; disconnecting is the way out there as well.
    fs.writeFileSync(env.paths.githubConfig, "{");
    await assert.rejects(startGithub(ctx, { owner: null, returnUrl: RETURN_URL }), /rusak; putuskan lalu hubungkan lagi/);
    await disconnectGithub(ctx);
    assert.equal((await connect()).status.state, "not-installed");
  });

  it("github-finish does not replace an App connected meanwhile; the same link opened twice is refused as before", async () => {
    const { state } = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    const pending = read(env.paths.githubPending);
    const code = github.newCode();
    await finishGithub(ctx, { code, state });
    await assert.rejects(finishGithub(ctx, { code, state }), REFUSED);
    const saved = read(env.paths.githubConfig);

    fs.writeFileSync(env.paths.githubPending, pending, { mode: 0o600 });
    Object.assign(github.app, evil);
    const { message } = await failure(() => finishGithub(ctx, { code: github.newCode(), state }));
    assert.match(message, /"Shiplite uji ab12" masih terhubung/);
    assert.match(message, /"Shiplite lain" sudah dibuat.*https:\/\/github\.com\/settings\/apps\/app-lain\/advanced$/);
    assert.equal(read(env.paths.githubConfig), saved);

    // A broken file: the new App is still named, because it exists on GitHub by now.
    fs.writeFileSync(env.paths.githubPending, pending, { mode: 0o600 });
    fs.writeFileSync(env.paths.githubConfig, "{");
    const broken = await failure(() => finishGithub(ctx, { code: github.newCode(), state }));
    assert.match(broken.message, /rusak; putuskan lalu hubungkan lagi.*"Shiplite lain" sudah dibuat.*\/apps\/app-lain\/advanced$/);
    assert.equal(read(env.paths.githubConfig), "{");
  });

  it("the App must belong to the account that was asked for", async () => {
    const user = { id: 666, login: "penyerang", type: "User" };
    const organization = { id: 9002, login: "Contoh-Org", type: "Organization" };
    for (const [owner, actual] of /** @type {[string | null, typeof user][]} */ ([
      ["Contoh-Org", user],
      ["Contoh-Org", { ...organization, login: "Contoh-Org2" }],
      ["penyerang", user],
      [null, organization],
    ])) {
      const { state } = await startGithub(ctx, { owner, returnUrl: RETURN_URL });
      Object.assign(github.app, evil, { owner: actual });
      const { message } = await failure(() => finishGithub(ctx, { code: github.newCode(), state }));
      assert.ok(message.includes(`milik ${actual.login}`) && message.includes(owner ?? "akun pribadi"), message);
      assert.match(message, /app-lain\/advanced$/);
      assert.ok(!fs.existsSync(env.paths.githubConfig));
      await assert.rejects(finishGithub(ctx, { code: github.newCode(), state }), REFUSED);
    }
    const { state } = await startGithub(ctx, { owner: "contoh-ORG", returnUrl: RETURN_URL });
    github.app.owner = organization;
    assert.equal((await finishGithub(ctx, { code: github.newCode(), state })).app?.owner, "Contoh-Org");
  });
});

describe("storing the connection", () => {
  it("github.json root 600 and written in full; a failure midway leaves nothing behind", async (t) => {
    await connect();
    const file = env.paths.githubConfig;
    const saved = read(file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(saved), { id: 4242, slug: "shiplite-uji-ab12", ...APP, ownerId: 9001, organization: false, privateKey: APP_PEM });
    assert.ok(!saved.includes("rahasia-klien-contoh"));
    await disconnectGithub(ctx);

    /** @type {[string, (request: import("./fixtures/github.js").FakeRequest) => Response | undefined, RegExp][]} */
    const failures = [
      ["GitHub mati", () => { throw new TypeError("fetch failed"); }, /tidak dapat dihubungi/],
      ["kode ditolak", () => answer(404, { message: "Not Found" }), /mulai lagi/],
      ["bukan JSON", () => new Response("<html>", { status: 201 }), /tidak dapat dibaca/],
      ["pengalihan", () => new Response(null, { status: 302, headers: { location: "https://example.com/" } }), /mengalihkan/],
    ];
    for (const [label, hook, expected] of failures) {
      const { state } = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
      github.hook = hook;
      const error = await failure(() => finishGithub(ctx, { code: github.newCode(), state }));
      assert.match(error.message, expected, label);
      github.hook = () => undefined;
      assert.ok(!fs.existsSync(file), label);
      // The state is used up: the user starts again.
      await assert.rejects(finishGithub(ctx, { code: github.newCode(), state }), REFUSED, label);
    }

    // A failed write: the new key is not left behind.
    const { state } = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    const { renameSync } = fs;
    const rename = t.mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
      if (to === file) throw new Error("disk penuh");
      renameSync(from, to);
    });
    assert.match((await failure(() => finishGithub(ctx, { code: github.newCode(), state }))).message, /disk penuh/);
    rename.mock.restore();
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith("github")), []);
  });

  it("a strange App answer from GitHub is not stored", async () => {
    const good = { id: 1, slug: "uji", name: "Uji", owner: { id: 9001, login: "contoh", type: "User" }, html_url: "https://github.com/apps/uji", pem: APP_PEM };
    const small = crypto.generateKeyPairSync("rsa", { modulusLength: 1024, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } }).privateKey;
    const elliptic = crypto.generateKeyPairSync("ec", { namedCurve: "P-256", publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } }).privateKey;
    for (const change of [
      { id: "1" },
      { id: 0 },
      { slug: "../x" },
      { name: "" },
      { name: 5 },
      { name: "a".repeat(200) },
      { owner: null },
      { owner: { id: 9001, login: "a/b", type: "User" } },
      { owner: { id: "9001", login: "contoh", type: "User" } },
      { html_url: "https://github.com.example.com/apps/uji" },
      { html_url: "http://github.com/apps/uji" },
      { html_url: "https://a@github.com/apps/uji" },
      { html_url: "javascript:alert(1)" },
      { pem: "bukan kunci" },
      { pem: small },
      { pem: elliptic },
      { pem: undefined },
    ]) {
      const { state } = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
      github.hook = () => answer(201, { ...good, ...change });
      const error = await failure(() => finishGithub(ctx, { code: github.newCode(), state }));
      assert.match(error.message, /^jawaban GitHub tidak dikenal/, JSON.stringify(change).slice(0, 80));
      assert.ok(!fs.existsSync(env.paths.githubConfig));
    }
    const { state } = await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    github.hook = (request) => (request.path.startsWith("/app-manifests/") ? answer(201, { ...good, slug: "uji_2", name: "Uji\u001b[31m\u202e merah" }) : undefined);
    const { app } = await finishGithub(ctx, { code: github.newCode(), state });
    assert.equal(app?.name, "Uji [31m merah");
  });

  it("disconnect: key and state deleted, link to delete the App given; even a broken file can be disconnected", async () => {
    await startGithub(ctx, { owner: null, returnUrl: RETURN_URL });
    const pending = read(env.paths.githubPending);
    await disconnectGithub(ctx);
    assert.ok(!fs.existsSync(env.paths.githubPending));
    await connect();
    fs.writeFileSync(env.paths.githubPending, pending);
    fs.writeFileSync(`${env.paths.githubConfig}.tmp`, APP_PEM); // leftover of a dead process
    assert.deepEqual(await disconnectGithub(ctx), { settingsUrl: "https://github.com/settings/apps/shiplite-uji-ab12/advanced" });
    for (const file of [env.paths.githubConfig, `${env.paths.githubConfig}.tmp`, env.paths.githubPending]) assert.ok(!fs.existsSync(file), file);
    assert.deepEqual(await githubStatus(ctx), { state: "none", app: null, repos: 0, problem: null });
    assert.deepEqual(await disconnectGithub(ctx), { settingsUrl: null });

    github.app.owner = { id: 9002, login: "Contoh-Org", type: "Organization" };
    await connect();
    assert.deepEqual(await disconnectGithub(ctx), { settingsUrl: "https://github.com/organizations/Contoh-Org/settings/apps/shiplite-uji-ab12/advanced" });

    fs.writeFileSync(env.paths.githubConfig, `${APP_PEM} rusak`);
    const status = await githubStatus(ctx);
    assert.equal(status.state, "broken");
    assert.match(String(status.problem), /github\.json rusak/);
    // JSON.parse's message holds a piece of the content.
    assert.ok(!inspect(status).includes("BEGIN"));
    assert.deepEqual(await disconnectGithub(ctx), { settingsUrl: null });
    assert.ok(!fs.existsSync(env.paths.githubConfig));
  });
});

describe("connection state", () => {
  it("App deleted on GitHub, suspended, or not installed: the right state and message", async () => {
    assert.deepEqual(await githubStatus(ctx), { state: "none", app: null, repos: 0, problem: null });
    await assert.rejects(listRepos(ctx), /GitHub belum dihubungkan/);
    assert.deepEqual(github.requests, []);

    assert.deepEqual((await connect()).status, { state: "not-installed", app: APP, repos: 0, problem: null });
    await assert.rejects(listRepos(ctx), /belum dipasang/);

    github.installations = [fakeInstallation([fakeRepo(1), fakeRepo(2)])];
    assert.deepEqual(await githubStatus(ctx), { state: "ok", app: APP, repos: 2, problem: null });

    github.installations = [fakeInstallation([fakeRepo(1)], { suspended_at: "2026-12-01T00:00:00Z" })];
    const suspended = await githubStatus(ctx);
    assert.deepEqual({ ...suspended, problem: null }, { state: "broken", app: APP, repos: 0, problem: null });
    assert.match(String(suspended.problem), /ditangguhkan/);
    assert.equal((await failure(() => listRepos(ctx))).code, "suspended");

    github.installations = [fakeInstallation([fakeRepo(1)])];
    // Suspended or uninstalled between the installation list and the token request.
    for (const [status, message, expected] of /** @type {[number, string, RegExp][]} */ ([
      [403, "This installation has been suspended", /ditangguhkan/],
      [404, "Not Found", /tidak lagi terpasang/],
    ])) {
      github.hook = (request) => (request.path.endsWith("/access_tokens") ? answer(status, { message }) : undefined);
      assert.match(String((await githubStatus(ctx)).problem), expected);
    }
    github.hook = () => undefined;

    github.app.exists = false;
    const deleted = await githubStatus(ctx);
    assert.equal(deleted.state, "broken");
    assert.match(String(deleted.problem), /sudah dihapus di GitHub/);
  });

  it("only the installation on the App owner's account is used, also after the account is renamed", async () => {
    await connect();
    const own = fakeInstallation([fakeRepo(1)], { account: { id: 9001, login: "nama-baru" } });
    // An App made public can be installed by anyone, including whoever takes the old account name.
    const foreign = [
      fakeInstallation([fakeRepo(7)], { id: 600, account: { id: 6666, login: "contoh" } }),
      fakeInstallation([fakeRepo(8)], { id: 601, account: null }),
      fakeInstallation([fakeRepo(9)], { id: 602, suspended_at: "2026-12-01T00:00:00Z", account: { id: 6667, login: "lain" } }),
    ];
    github.installations = [...foreign, own];
    assert.deepEqual(await githubStatus(ctx), { state: "ok", app: APP, repos: 1, problem: null });
    assert.deepEqual((await listRepos(ctx)).map((r) => r.id), [1]);
    assert.equal((await failure(() => withRepoToken(ctx, 7, { metadata: "read" }, () => assert.fail("tidak boleh dijalankan")))).code, "not_found");
    assert.ok([...github.tokens.values()].every((token) => token.installation === own.id));
    github.installations = foreign;
    assert.equal((await githubStatus(ctx)).state, "not-installed");
    await assert.rejects(withRepoToken(ctx, 7, { metadata: "read" }, () => assert.fail("tidak boleh dijalankan")), /belum dipasang/);

    // No account ID in the manifest answer: the name is matched, ignoring case.
    github.app.owner = { login: "Contoh", type: "User" };
    await disconnectGithub(ctx);
    await connect();
    github.installations = [fakeInstallation([fakeRepo(1), fakeRepo(2)]), fakeInstallation([fakeRepo(7)], { id: 600, account: { id: 6666, login: "lain" } })];
    assert.equal((await githubStatus(ctx)).repos, 2);
  });

  it("GitHub down or answering strangely: broken with the cause, never throws", async () => {
    await connect();
    github.installations = [fakeInstallation([fakeRepo(1)])];
    /** @type {[() => Response, RegExp][]} */
    const cases = [
      [() => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ENOTFOUND" }) }); }, /tidak dapat dihubungi.*ENOTFOUND/],
      [() => { throw new DOMException("timeout", "TimeoutError"); }, /tidak menjawab dalam 15 detik/],
      [() => new Response("<h1>Unicorn</h1>", { status: 502 }), /sedang bermasalah \(502\)/],
      [() => answer(200, { bukan: "daftar" }), /jawaban GitHub tidak dikenal/],
      [() => answer(200, [{ id: "1" }]), /jawaban GitHub tidak dikenal/],
      [() => new Response("x".repeat(11 * 1024 * 1024), { status: 200 }), /terlalu besar/],
    ];
    for (const [hook, expected] of cases) {
      github.hook = hook;
      const status = await githubStatus(ctx);
      assert.equal(status.state, "broken");
      assert.deepEqual(status.app, APP);
      assert.match(String(status.problem), expected);
    }
  });

  it("server clock off: the message names the clock, not a deleted App", async () => {
    await connect();
    github.installations = [fakeInstallation([fakeRepo(1)])];
    const real = clock;
    ctx = { ...ctx, sys: { ...ctx.sys, now: () => new Date(real + 45_000) } };
    assert.equal((await githubStatus(ctx)).state, "ok");
    for (const skew of [20 * 60_000, -20 * 60_000]) {
      ctx = { ...ctx, sys: { ...ctx.sys, now: () => new Date(real + skew) } };
      const { state, problem } = await githubStatus(ctx);
      assert.equal(state, "broken");
      assert.match(String(problem), /jam server berbeda 20 menit dari GitHub.*timedatectl/);
    }
  });

  it("rate limit: says when it ends if GitHub tells", async () => {
    await connect();
    const reset = String(clock / 1000 + 14 * 60 - 5);
    for (const [response, expected] of /** @type {[() => Response, RegExp][]} */ ([
      [() => answer(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }), /coba lagi dalam 14 menit$/],
      [() => answer(429, { message: "x" }, { "retry-after": "61" }), /coba lagi dalam 2 menit$/],
      [() => answer(403, { message: "You have exceeded a secondary rate limit" }), /coba lagi nanti$/],
      [() => answer(429, { message: "x" }, { "x-ratelimit-reset": "abc", "retry-after": "-5" }), /coba lagi nanti$/],
    ])) {
      github.hook = response;
      const error = await failure(() => listRepos(ctx));
      assert.equal(error.code, "rate_limited");
      assert.match(error.message, expected);
    }
  });

  it("shiplite check shows the GitHub connection", async () => {
    const check = async () => (await runNamedChecks(ctx)).filter(({ name }) => name === "GitHub").map((c) => c.check);
    assert.deepEqual(await check(), [{ status: "skip", label: "GitHub tidak dihubungkan" }]);
    await connect();
    assert.deepEqual(await check(), [{ status: "warn", label: "GitHub App Shiplite uji ab12 belum dipasang", fix: `buka ${APP.url}/installations/new` }]);
    github.installations = [fakeInstallation([fakeRepo(1)])];
    assert.deepEqual(await check(), [{ status: "ok", label: "GitHub App Shiplite uji ab12 dapat membuka 1 repositori" }]);
    github.app.exists = false;
    const [broken] = await check();
    assert.equal(broken?.status, "warn");
    assert.match(String(broken?.label), /^GitHub: .*sudah dihapus/);
  });
});

describe("repositories and tokens", () => {
  it("more than 100 repositories: all pages are read, at most 1,000", async () => {
    await connect();
    const repos = Array.from({ length: 1234 }, (_, i) => fakeRepo(i + 1));
    for (const [total, expected, pages] of [[0, 0, 1], [100, 100, 1], [101, 101, 2], [250, 250, 3], [1000, 1000, 10], [1234, 1000, 10]]) {
      github.installations = [fakeInstallation(repos.slice(0, total))];
      github.requests.length = 0;
      const list = await listRepos(ctx);
      assert.equal(list.length, expected);
      assert.equal(new Set(list.map((r) => r.id)).size, expected);
      assert.equal(github.requests.filter((r) => r.path === "/installation/repositories").length, pages, `halaman untuk ${total}`);
    }
  });

  it("shape of one repository, and the bound application is recognised by id", async () => {
    await connect();
    createAppAccount({ paths: env.paths, sys: fake.sys }, "words");
    createAppAccount({ paths: env.paths, sys: fake.sys }, "lama");
    writeAppOrigin(env.paths, "words", { repo: { id: 7, fullName: "contoh/nama-lama" } });
    github.installations = [fakeInstallation([fakeRepo(7, "contoh/nama.baru"), { ...fakeRepo(8), private: false, pushed_at: null }])];
    assert.deepEqual(await listRepos(ctx), [
      { id: 7, fullName: "contoh/nama.baru", private: true, pushedAt: "2026-11-24T09:00:00.000Z", apps: ["words"] },
      { id: 8, fullName: "contoh/repo-8", private: false, pushedAt: null, apps: [] },
    ]);
    // Date.parse ignores text in parentheses, so the original text must not be passed on.
    github.installations = [fakeInstallation([{ ...fakeRepo(7), pushed_at: "24 Nov 2026 09:00 GMT (<img src=x>)" }])];
    assert.equal((await listRepos(ctx))[0]?.pushedAt, "2026-11-24T09:00:00.000Z");
    for (const change of [{ id: "7" }, { full_name: "contoh" }, { full_name: "a/b\n" }, { private: "ya" }, { pushed_at: "kemarin" }]) {
      github.hook = (request) => (request.path === "/installation/repositories" ? answer(200, { total_count: 1, repositories: [{ ...fakeRepo(7), ...change }] }) : undefined);
      await assert.rejects(listRepos(ctx), /jawaban GitHub tidak dikenal/, JSON.stringify(change));
    }
  });

  it("a token is requested for one repository and only the permissions that operation uses", async () => {
    await connect();
    github.installations = [fakeInstallation([fakeRepo(7), fakeRepo(8)])];
    const minted = () => github.requests.filter((r) => r.path.endsWith("/access_tokens")).map((r) => r.body);

    github.requests.length = 0;
    await githubStatus(ctx);
    await listRepos(ctx);
    assert.deepEqual(minted(), Array(2).fill({ permissions: { metadata: "read" } }));

    github.requests.length = 0;
    const permissions = /** @type {const} */ ({ secrets: "write", metadata: "read" });
    const repo = await withRepoToken(ctx, 7, permissions, (client) => client.request("GET", "/repositories/7"));
    assert.equal(repo.full_name, "contoh/repo-7");
    assert.deepEqual(minted(), [{ repository_ids: [7], permissions }]);
    assert.equal((await failure(() => withRepoToken(ctx, 7, permissions, (client) => client.request("GET", "/repositories/8")))).code, "not_found");

    const missing = await failure(() => withRepoToken(ctx, 99, permissions, () => assert.fail("tidak boleh dijalankan")));
    assert.equal(missing.code, "not_found");
    assert.match(missing.message, /repositori tidak ada, atau belum diizinkan/);
    github.granted.secrets = "read";
    const denied = await failure(() => withRepoToken(ctx, 7, permissions, () => assert.fail("tidak boleh dijalankan")));
    assert.equal(denied.code, "forbidden");
    assert.match(denied.message, /izin/);

    for (const id of [0, -1, 1.5, "7", null, Number.MAX_VALUE]) await assert.rejects(withRepoToken(ctx, /** @type {any} */ (id), permissions, () => null), /ID repositori/);
    for (const bad of [{}, null, { secrets: "admin" }]) await assert.rejects(withRepoToken(ctx, 7, /** @type {any} */ (bad), () => null), /izin token/);
  });

  it("one token for all allowed repositories, with only the permissions asked for", async () => {
    await connect();
    const permissions = /** @type {const} */ ({ actions: "read", contents: "read", metadata: "read" });
    await assert.rejects(withInstallationToken(ctx, permissions, () => assert.fail("tidak boleh dijalankan")), /belum dipasang/);
    github.installations = [fakeInstallation([fakeRepo(7), fakeRepo(8)])];
    github.requests.length = 0;
    const names = await withInstallationToken(ctx, permissions, async (client) => {
      const repos = [await client.request("GET", "/repositories/7"), await client.request("GET", "/repositories/8")];
      return repos.map((repo) => repo.full_name);
    });
    assert.deepEqual(names, ["contoh/repo-7", "contoh/repo-8"]);
    assert.deepEqual(github.requests.map((r) => r.path), ["/app/installations", "/app/installations/501/access_tokens", "/repositories/7", "/repositories/8"]);
    assert.deepEqual(github.requests[1]?.body, { permissions });
    for (const bad of [{}, null, { secrets: "admin" }]) await assert.rejects(withInstallationToken(ctx, /** @type {any} */ (bad), () => null), /izin token/);
  });

  it("a token for another repository, or without a repository list, is not used", async () => {
    await connect();
    github.installations = [fakeInstallation([fakeRepo(7)])];
    for (const repositories of [undefined, [], [fakeRepo(8)], [fakeRepo(7), fakeRepo(8)]]) {
      github.hook = (request) => (request.path.endsWith("/access_tokens") ? answer(201, { token: "ghs_contoh", repositories }) : undefined);
      await assert.rejects(withRepoToken(ctx, 7, { metadata: "read" }, () => assert.fail("tidak boleh dijalankan")), /jawaban GitHub tidak dikenal/);
    }
  });
});

describe("API client", () => {
  it("the API address is only replaced by SHIPLITE_GITHUB_API: https, or http on this server", async () => {
    /** @type {string[]} */
    const seen = [];
    const spy = /** @type {typeof fetch} */ (async (url) => {
      seen.push(String(url));
      return answer(200, []);
    });
    const now = () => new Date(clock);
    const name = "SHIPLITE_GITHUB_API";
    try {
      await createGithub({ fetch: spy, now }).app(APP_PEM, 1).installations();
      process.env[name] = "http://127.0.0.1:8080/api/";
      await createGithub({ fetch: spy, now }).app(APP_PEM, 1).installations();
      for (const bad of ["http://github.example.com", "bukan alamat", "https://a:b@example.com", "https://example.com/?a=1", "file:///etc"]) {
        process.env[name] = bad;
        assert.throws(() => createGithub({ fetch: spy, now }), /SHIPLITE_GITHUB_API/, bad);
      }
    } finally {
      delete process.env[name];
    }
    assert.deepEqual(seen, ["https://api.github.com/app/installations?per_page=100", "http://127.0.0.1:8080/api/app/installations?per_page=100"]);
    // Not from a request.
    const { data } = await call({ op: "github-start", owner: null, returnUrl: RETURN_URL, apiUrl: "https://example.com" });
    await call({ op: "github-finish", code: github.newCode(), state: data.state, apiUrl: "https://example.com" });
    assert.equal(github.requests[0]?.method, "POST"); // fakeGithub refuses any host but api.github.com
  });

  it("a path that leaves the API address is refused before anything is sent", async () => {
    const client = createGithub({ fetch: () => assert.fail("tidak boleh dikirim"), now: () => new Date(clock) }).installation("ghs_contoh");
    for (const bad of ["repos", "//example.com/x", "/repos/../user", "/a/%2e%2e/b", "/a?b=1", "/a#b", "/a b", "@example.com/"]) {
      await assert.rejects(client.request("GET", bad), /path API/, bad);
    }
  });

  it("GitHub's message is cut, cleaned and masked; errors carry no secrets", async () => {
    const token = `ghs_${"Ab1".repeat(130)}`;
    const other = "ghs_12345_eyJhbGciOi.eyJpc3Mi.c2ln-bmF0dXJl";
    const message = `awal\n\u001b[31m\u202e ${token} ${other} -----BEGIN RSA PRIVATE KEY----- MIIabc`;
    const client = (/** @type {() => Promise<Response>} */ reply) => createGithub({ fetch: /** @type {any} */ (reply), now: () => new Date(clock) }).installation(token);
    const refused = await failure(() => client(async () => answer(422, { message })).request("PUT", "/x", { body: { value: "isi" } }));
    assert.ok(refused instanceof GithubError);
    assert.equal(refused.status, 422);
    assert.equal(refused.message, "GitHub menolak PUT (422): awal [31m <rahasia> <rahasia> <rahasia>");
    const long = await failure(() => client(async () => answer(422, { message: "x".repeat(5000) })).request("GET", "/x"));
    assert.ok(long.message.length < 260);
    // fetch quotes an invalid header value in its message.
    const network = await failure(() => client(async () => { throw new TypeError(`"Bearer ${token}" is an invalid header value`); }).request("GET", "/x"));
    for (const error of [refused, network]) assert.ok(!inspect(error, { depth: 9, showHidden: true }).includes(token));
    // The client masks the one-time code itself, without relying on the agent's maskSecrets.
    const code = "kode-sekali-pakai-0123";
    for (const reply of [async () => answer(400, { message: `bad ${code}` }), async () => { throw new TypeError(`fetch ${code}`); }]) {
      const error = await failure(() => createGithub({ fetch: /** @type {any} */ (reply), now: () => new Date(clock) }).convertManifest(code));
      assert.match(error.message, /<rahasia>$/);
      assert.ok(!inspect(error, { depth: 9, showHidden: true }).includes(code));
    }
  });
});

describe("log of a job", () => {
  const LIMIT = 512 * 1024;
  const LOG = "/repositories/7/actions/jobs/70/logs";
  /** A client with a token of the watcher. */
  async function open() {
    await connect();
    github.installations = [fakeInstallation([fakeRepo(7)])];
    return withInstallationToken(ctx, { actions: "read", contents: "read", metadata: "read" }, (client) => client);
  }
  /** GitHub sends the log request to this address. @param {string | null} location @param {number} [status] */
  const redirectTo = (location, status = 302) => {
    github.hook = (request) => (request.path.endsWith("/logs") ? new Response(null, { status, headers: location === null ? {} : { location } }) : undefined);
  };
  const GOOD = `https://productionresultssa7.blob.core.windows.net/x?sig=${SIGNATURE}`;

  it("the redirect is followed with HEAD and then a range of the last 512 KB, without the token", async () => {
    const client = await open();
    const line = "2026-12-22T10:00:00.0000000Z baris log\n";
    const long = line.repeat(Math.ceil((LIMIT * 1.5) / line.length));
    for (const [text, start] of /** @type {[string, number][]} */ ([[long, long.length - LIMIT], [line, 0]])) {
      github.contents(7).logs.set(70, Buffer.from(text));
      github.downloads.length = 0;
      assert.equal(await client.jobLog(LOG), text.slice(start));
      assert.deepEqual(github.downloads.map((d) => [d.method, d.headers.get("range")]), [["HEAD", null], ["GET", `bytes=${start}-`]]);
      for (const { headers } of github.downloads) {
        assert.equal(headers.get("authorization"), null);
        assert.equal(headers.get("accept-encoding"), "identity", "the size is that of the text itself");
      }
    }
    github.contents(7).logs.set(70, Buffer.alloc(0));
    github.downloads.length = 0;
    assert.equal(await client.jobLog(LOG), "");
    assert.equal(github.downloads.length, 1);
  });

  it("a redirect to any other address opens nothing", async () => {
    const client = await open();
    for (const location of [
      "https://example.com/x",
      "https://productionresultssa7.blob.core.windows.net.example.com/x",
      "https://example.com/productionresultssa7.blob.core.windows.net",
      "https://example.com#productionresultssa7.blob.core.windows.net",
      "https://xproductionresultssa7.blob.core.windows.net/x",
      "https://x.productionresultssa7.blob.core.windows.net/x",
      "https://productionresultssa.blob.core.windows.net/x",
      "https://productionresultssa7x.blob.core.windows.net/x",
      "https://lain7.blob.core.windows.net/x",
      "http://productionresultssa7.blob.core.windows.net/x",
      "https://productionresultssa7.blob.core.windows.net:8443/x",
      "https://a@productionresultssa7.blob.core.windows.net/x",
      "https://a:b@productionresultssa7.blob.core.windows.net/x",
      "https://:b@productionresultssa7.blob.core.windows.net/x",
      "https://productionresultssa7.blob.core.windows.net@example.com/x",
      "https://api.github.com/x",
      "https://127.0.0.1/x",
      "http://192.0.2.1/latest/meta-data",
      "file:///etc/shadow",
      "//productionresultssa7.blob.core.windows.net/x",
      "/x",
      "",
      `https://productionresultssa7.blob.core.windows.net/${"a".repeat(9000)}`,
      null,
    ]) {
      redirectTo(location);
      assert.equal(await client.jobLog(LOG), null, String(location));
      assert.deepEqual(github.downloads, [], String(location));
    }
    for (const status of [200, 301, 303, 307, 410, 451]) {
      redirectTo(GOOD, status);
      assert.equal(await client.jobLog(LOG), null, String(status));
    }
    github.hook = (request) => (request.path.endsWith("/logs") ? answer(200, GOOD) : undefined);
    assert.equal(await client.jobLog(LOG), null, "an address in the body is no redirect");
    assert.deepEqual(github.downloads, []);
  });

  it("a second redirect, a log that is gone, a strange size, or an answer above the limit gives no log", async () => {
    const client = await open();
    redirectTo(GOOD);
    const size = (/** @type {string | null} */ length) => () => new Response(null, { status: 200, headers: length === null ? {} : { "content-length": length } });
    const again = () => new Response(null, { status: 302, headers: { location: GOOD, "content-length": "5" } });
    /** @type {[string, () => Response, (() => Response) | null][]} GET null = never sent */
    const cases = [
      ["HEAD redirected", again, null],
      ["HEAD 410", () => new Response(null, { status: 410, headers: { "content-length": "5" } }), null],
      ["no size", size(null), null],
      ["size is no number", size("1e3"), null],
      ["negative size", size("-1"), null],
      ["GET redirected", size("5"), again],
      ["GET 410", size("5"), () => new Response("x", { status: 410 })],
      ["GET 403, the address has expired", size("5"), () => new Response("x", { status: 403 })],
      ["the range is ignored and all is sent", size("5"), () => new Response("x".repeat(LIMIT + 1), { status: 200 })],
      ["more than was asked for", size("5"), () => new Response("x".repeat(LIMIT + 1), { status: 206 })],
    ];
    for (const [label, head, get] of cases) {
      github.downloads.length = 0;
      github.storageHook = (method) => (method === "HEAD" ? head() : (get ?? assert.fail)());
      assert.equal(await client.jobLog(LOG), null, label);
      assert.deepEqual(github.downloads.map((d) => d.method), get === null ? ["HEAD"] : ["HEAD", "GET"], label);
    }
  });

  it("an answer that never ends is cut off at the limit", async () => {
    const client = await open();
    redirectTo(GOOD);
    let sent = 0;
    let closed = false;
    const endless = () => new ReadableStream({
      pull: (controller) => { sent += 65_536; controller.enqueue(new Uint8Array(65_536)); },
      cancel: () => { closed = true; },
    });
    github.storageHook = (method) => (method === "HEAD" ? new Response(null, { status: 200, headers: { "content-length": "5" } }) : new Response(endless(), { status: 206 }));
    assert.equal(await client.jobLog(LOG), null);
    assert.ok(closed && sent < LIMIT * 2, String(sent));
  });

  it("trouble with the storage is an error that says so, without the address: the log can be there later", async () => {
    const client = await open();
    redirectTo(GOOD);
    const head = () => new Response(null, { status: 200, headers: { "content-length": "5" } });
    const cut = () => new Response(new ReadableStream({ pull: (controller) => controller.error(new TypeError(`terminated ${GOOD}`)) }), { status: 206 });
    /** @type {[string, () => Response, string, number][]} */
    const cases = [
      ["500", () => new Response(null, { status: 500 }), "other", 500],
      ["503", () => new Response(`sibuk ${GOOD}`, { status: 503 }), "other", 503],
      ["429", () => new Response(null, { status: 429 }), "other", 429],
      ["404", () => new Response(null, { status: 404 }), "not_found", 404],
      ["unreachable", () => { throw new TypeError(`fetch failed ${GOOD}`); }, "network", 0],
      ["timeout", () => { throw new DOMException(`timeout ${GOOD}`, "TimeoutError"); }, "network", 0],
    ];
    for (const [label, reply, code, status] of cases) {
      for (const part of ["HEAD", "GET"]) {
        github.storageHook = (method) => (method === part ? reply() : head());
        const error = await failure(() => client.jobLog(LOG));
        assert.ok(error instanceof GithubError, `${part} ${label}`);
        assert.deepEqual([error.code, error.status], [code, status], `${part} ${label}`);
        assert.match(error.message, /^(?:penyimpanan log|log build)/);
        assert.ok(!inspect(error, { depth: 9, showHidden: true }).includes(SIGNATURE), `${part} ${label}`);
      }
    }
    github.storageHook = (method) => (method === "HEAD" ? head() : cut());
    const broken = await failure(() => client.jobLog(LOG));
    assert.equal(broken.code, "network");
    assert.ok(!inspect(broken, { depth: 9, showHidden: true }).includes(SIGNATURE));
  });

  it("the storage gets no more time than the API", async (t) => {
    const client = await open();
    github.contents(7).logs.set(70, Buffer.from("log"));
    const timeouts = t.mock.method(AbortSignal, "timeout");
    assert.equal(await client.jobLog(LOG), "log");
    assert.deepEqual(timeouts.mock.calls.map((made) => made.arguments), [[15_000], [15_000]], "one for the API, one for the storage");
  });

  it("the API itself refusing, limiting or not answering is an error, not a missing log", async () => {
    const client = await open();
    for (const [reply, code] of /** @type {[() => Response, string][]} */ ([
      [() => answer(401, { message: "Bad credentials" }), "unauthorized"],
      [() => answer(429, { message: "x" }), "rate_limited"],
      [() => { throw new TypeError("fetch failed"); }, "network"],
      [() => answer(502, {}), "other"],
      [() => answer(404, { message: "Not Found" }), "not_found"],
      [() => answer(401, { message: "x" }, { date: new Date(clock - 20 * 60_000).toUTCString() }), "other"],
    ])) {
      github.hook = (request) => (request.path.endsWith("/logs") ? reply() : undefined);
      assert.equal((await failure(() => client.jobLog(LOG))).code, code);
    }
  });

  it("the API host itself may hold the log only when SHIPLITE_GITHUB_API replaces it", async () => {
    const now = () => new Date(clock);
    /** @type {{ url: string, auth: string | null }[]} */
    let seen = [];
    /** @param {string} location */
    const read = (location, /** @type {string | undefined} */ apiUrl) => {
      seen = [];
      const spy = /** @type {any} */ (async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
        seen.push({ url, auth: new Headers(init.headers).get("authorization") });
        if (url.endsWith("/logs")) return new Response(null, { status: 302, headers: { location } });
        return init.method === "HEAD" ? new Response(null, { status: 200, headers: { "content-length": "3" } }) : new Response("log", { status: 206 });
      });
      return createGithub({ fetch: spy, now, ...(apiUrl === undefined ? {} : { apiUrl }) }).installation("ghs_contoh").jobLog(LOG);
    };
    const fakeApi = "http://127.0.0.1:8080/api";
    assert.equal(await read("http://127.0.0.1:8080/storage/70", fakeApi), "log");
    assert.deepEqual(seen.map((s) => s.auth), ["Bearer ghs_contoh", null, null]);
    assert.equal(await read(GOOD, fakeApi), "log");
    for (const [location, apiUrl] of /** @type {[string, string | undefined][]} */ ([
      ["http://127.0.0.1:8081/storage/70", fakeApi],
      ["http://a@127.0.0.1:8080/storage/70", fakeApi],
      ["http://127.0.0.1:8080/storage/70", undefined],
      ["https://api.github.com/storage/70", undefined],
    ])) {
      assert.equal(await read(location, apiUrl), null, location);
      assert.equal(seen.length, 1, location);
    }
  });

  it("the signed address is in no error, log or journal", async () => {
    const client = await open();
    github.contents(7).logs.set(70, Buffer.from("log"));
    /** @type {any[]} */
    const results = [];
    for (const hook of [
      (/** @type {string} */ _method, /** @type {URL} */ url) => { throw new TypeError(`fetch failed: ${url.href}`); },
      (/** @type {string} */ _method, /** @type {URL} */ url) => new Response(null, { status: 302, headers: { location: url.href } }),
      (/** @type {string} */ method, /** @type {URL} */ url) => { if (method === "GET") throw new Error(url.href); return undefined; },
    ]) {
      github.storageHook = hook;
      results.push(await client.jobLog(LOG).catch((error) => error));
    }
    assert.deepEqual(results.map((result) => result?.code ?? null), ["network", null, "network"]);
    redirectTo(`https://example.com/?sig=${SIGNATURE}`);
    results.push(await client.jobLog(LOG));
    // Any other request that is redirected still fails, without the address.
    github.hook = () => new Response(null, { status: 302, headers: { location: GOOD } });
    results.push(await failure(() => client.request("GET", "/repositories/7")));
    assert.ok(![...results.map((r) => inspect(r, { depth: 9, showHidden: true })), ...fake.logs, ...fake.calls].join("\n").includes(SIGNATURE));
  });
});

describe("agent operations", () => {
  const OPS = ["github-start", "github-finish", "github-status", "github-repos", "github-disconnect"];

  it("the old socket refuses every github-* operation", async () => {
    await connect();
    const before = read(env.paths.githubConfig);
    for (const op of OPS) {
      const request = { op, owner: null, returnUrl: RETURN_URL, code: github.newCode(), state: "x".repeat(43) };
      assert.deepEqual(await call(request, { admin: false }), { ok: false, error: "operasi tidak dikenal" }, op);
    }
    assert.equal(read(env.paths.githubConfig), before);
  });

  it("App key, token, code and state are not in logs, answers or error messages; maskSecrets knows code and state", async () => {
    /** @type {string[]} */
    const seen = [];
    const secrets = [APP_PEM.split("\n")[1] ?? "", "rahasia-klien-contoh"];
    assert.ok(secrets[0] !== "");
    const run = async (/** @type {Record<string, unknown>} */ request) => {
      const response = await call({ ...request, actor: "budi" });
      seen.push(JSON.stringify(response));
      return response;
    };
    const start = async () => {
      const { data } = await call({ op: "github-start", owner: null, returnUrl: RETURN_URL, actor: "budi" }); // the only answer that holds the state
      const code = github.newCode();
      secrets.push(data.state, code);
      return { op: "github-finish", code, state: data.state };
    };

    github.installations = [fakeInstallation([fakeRepo(1)])];
    const first = await start();
    assert.equal((await run(first)).data.state, "ok");
    assert.equal((await run(first)).ok, false);
    assert.equal((await run({ op: "github-status" })).data.repos, 1);
    assert.equal((await run({ op: "github-repos" })).data.length, 1);

    // A GitHub that echoes all it receives, and an unexpected error that holds code and state.
    github.hook = (request) => answer(500, { message: `${request.path} ${request.auth}` });
    await run({ op: "github-status" });
    await run({ op: "github-repos" });
    await run({ op: "github-disconnect" });
    await run(await start());
    const last = await start();
    github.hook = () => { throw new Error(`${last.code} ${last.state}`); };
    await run(last);
    github.hook = () => undefined;
    const broken = await start();
    const now = ctx.sys.now;
    ctx.sys.now = () => { throw new Error(`rusak ${broken.code} ${broken.state}`); };
    assert.equal((await run(broken)).error, "kesalahan internal agent");
    ctx.sys.now = now;
    assert.equal((await run({ op: "github-disconnect" })).ok, true);

    secrets.push(...github.tokens.keys(), ...github.requests.flatMap((r) => (r.auth === null ? [] : [r.auth])));
    assert.ok(github.tokens.size > 0);
    const text = [...seen, ...fake.logs, ...fake.calls].join("\n");
    for (const secret of secrets) assert.ok(!text.includes(secret), secret.slice(0, 12));
    assert.match(fake.logs.join("\n"), /\[agent\] error: rusak <rahasia> <rahasia>/);
    for (const line of ["github-start oleh budi", "github-finish App 4242 shiplite-uji-ab12 milik contoh oleh budi", "github-disconnect oleh budi"]) assert.ok(fake.logs.includes(`[agent] ${line}`), line);

    assert.equal(maskSecrets("a kode-sekali-pakai b state-sekali-pakai", { code: "kode-sekali-pakai", state: "state-sekali-pakai" }), "a <rahasia> b <rahasia>");
  });
});
