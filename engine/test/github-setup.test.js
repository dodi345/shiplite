// @ts-check
// The repository of an app: inspect, bind, store secrets, pull request, and follow the result (lib/github-setup.js),
// through the real agent operations, jobs, and terminal commands, against a fake GitHub.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { handleRequest } from "../lib/agent.js";
import { callerWorkflow, checkRepoFree, sshPort } from "../lib/app-admin.js";
import { main } from "../lib/cli.js";
import { addAppKey, generateAppKey, keepOnlyAppKey } from "../lib/keys.js";
import { finishGithub, startGithub } from "../lib/github-admin.js";
import { inspectRepo, removeRepoSecrets, repoProgress } from "../lib/github-setup.js";
import { readJob, runJob, startJob } from "../lib/jobs.js";
import { appPaths, createAppAccount, isRegistered, readAppOrigin, writeAppOrigin } from "../lib/registry.js";
import { createSpace, inSpace } from "../lib/spaces.js";
import { answer, fakeGithub, fakeInstallation, fakeRepo } from "./fixtures/github.js";
import { createTestEnv, fakeSystem, holdLock, nodeManifest } from "./helpers.js";

const IP = "203.0.113.10";
const REPO = 7;
const NAME = "contoh/words";
const BRANCH = "shiplite/setup";
const WORKFLOW = ".github/workflows/deploy.yml";
const THREE = ["DEPLOY_HOST", "DEPLOY_HOST_KEY", "DEPLOY_SSH_KEY"];
const MANIFEST = nodeManifest("words", { port: 4500 });
const TEXT = `${JSON.stringify(MANIFEST, null, 2)}\n`;
const LINK = /sudo shiplite github-link words contoh\/words/;

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {ReturnType<typeof fakeGithub>} */
let github;
/** @type {ReturnType<typeof fakeSystem>} */
let fake;
/** @type {any} */
let ctx;
/** SSH port according to sshd and ss. */
let ssh = 22;

beforeEach(async () => {
  env = createTestEnv();
  ssh = 22;
  fake = fakeSystem({
    runHook: (cmd) => {
      if (cmd === "sshd") return { status: 0, stdout: `port ${ssh}\npermitrootlogin no\n`, stderr: "" };
      if (cmd === "ss") return { status: 0, stdout: `LISTEN 0 128 0.0.0.0:${ssh} 0.0.0.0:* users:(("sshd",pid=1,fd=3))\n`, stderr: "" };
      return undefined;
    },
  });
  github = fakeGithub({ now: () => fake.sys.now(), installations: [fakeInstallation([fakeRepo(REPO, NAME), fakeRepo(8, "contoh/lain")])] });
  ctx = { paths: env.paths, sys: fake.sys, fetch: github.fetch, detectIp: async () => IP, admin: true };
  const { state } = await startGithub(ctx, { owner: null, returnUrl: "https://panel.example.com/github/callback" });
  await finishGithub(ctx, { code: github.newCode(), state });
  github.contents(REPO).push({ "package.json": "{}\n", "src/index.js": "// code\n" });
  github.requests.length = 0;
  github.tokens.clear();
});
afterEach(() => env.cleanup());

const repo = () => github.contents(REPO);
const fakeInfo = () => /** @type {import("./fixtures/github.js").FakeRepo} */ (github.installations[0]?.repos[0]);
/** @param {Record<string, unknown>} request */
const call = async (request) => /** @type {{ ok: boolean, data?: any, error?: string }} */ (await handleRequest({ actor: "budi", ...request }, ctx));
/** App registered without a key, like the panel's GitHub path. */
const register = (name = "words", port = 4500) => createAppAccount(ctx, name, { reservedPort: port });
const keys = () => (fs.existsSync(env.paths.deployAuthorizedKeys) ? fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8") : "");
/** Public keys that are allowed for one app. */
const allowed = (name = "words") => keys().split("\n").filter((line) => line.endsWith(` deploy-${name}`)).map((line) => line.split(" ").at(-2));
const secretNames = () => [...repo().secrets.keys()].sort();

/** Public key of the private key in the secret; null = not stored yet. */
function secretKey() {
  const text = repo().secret("DEPLOY_SSH_KEY");
  if (text === null) return null;
  const file = path.join(env.root, "test-key");
  fs.writeFileSync(file, text, { mode: 0o600 });
  try {
    return execFileSync("ssh-keygen", ["-y", "-f", file], { encoding: "utf8" }).split(" ")[1]?.trim();
  } finally {
    fs.rmSync(file);
  }
}

/** A job through its real record and log. @param {any} request */
async function job(request) {
  const { id } = await startJob(ctx, { actor: "budi", secret: null, ...request });
  const done = await runJob(ctx, id);
  const file = fs.readFileSync(path.join(env.paths.jobs, id, "job.json"), "utf8");
  return { ...done, log: readJob(ctx, id).text, file };
}
const setup = (/** @type {unknown} */ manifest = MANIFEST, app = "words", id = REPO) => job({ type: "github-setup", target: app, args: { repo: id, manifest } });
/** @param {Awaited<ReturnType<typeof setup>>} result */
const ok = (result) => assert.equal(result.status, "ok", result.error ?? "");
/** @param {Awaited<ReturnType<typeof setup>>} result @param {RegExp} pattern */
const refused = (result, pattern) => {
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", pattern);
};

/** Setup succeeded: one identical key on both sides, one open pull request with both files. */
function assertReady() {
  assert.deepEqual(allowed(), [secretKey()]);
  assert.deepEqual(repo().pulls.map((pull) => pull.state), ["open"]);
  const files = repo().files(BRANCH);
  assert.equal(files["deploy.json"], TEXT);
  assert.equal(files[WORKFLOW], callerWorkflow("main"));
  assert.deepEqual(Object.keys(files).sort(), [WORKFLOW, "deploy.json", "package.json", "src/index.js"]);
}

describe("github-setup", () => {
  it("full path: secrets, one commit with two files, one pull request; the key in the secret = the key in authorized_keys", async () => {
    register();
    const base = repo().refs.get("main");
    const result = await setup();
    ok(result);
    assertReady();
    assert.deepEqual(secretNames(), THREE);
    assert.equal(repo().secret("DEPLOY_HOST"), IP);
    assert.equal(repo().secret("DEPLOY_HOST_KEY"), fs.readFileSync(env.paths.hostKey, "utf8").trim().split(/\s+/).slice(0, 2).join(" "));
    assert.equal(repo().refs.get("main"), base, "the default branch is unchanged");
    const commit = repo().commits.get(repo().refs.get(BRANCH) ?? "");
    assert.deepEqual(commit?.parents, [base]);

    const [pull] = repo().pulls;
    assert.equal(pull.base.ref, "main");
    assert.match(pull.body, /https:\/\/words\.example\.com/);
    assert.match(pull.body, /`deploy\.json`[\s\S]*`\.github\/workflows\/deploy\.yml`/);
    assert.ok(!pull.body.includes(IP) && !pull.title.includes(IP));
    assert.ok(result.log.includes(pull.html_url));
    assert.deepEqual(readAppOrigin(env.paths, "words").repo, { id: REPO, fullName: NAME });
    const generated = fake.calls.filter((line) => line.startsWith("ssh-keygen "));
    assert.ok(generated.length === 1 && generated[0]?.includes(` -f ${env.paths.jobSecrets}/`), "the temporary key file is only on root's tmpfs");
    assert.deepEqual(fs.readdirSync(env.paths.jobSecrets), [], "the temporary key file is deleted");
    assert.equal(fs.statSync(env.paths.jobSecrets).mode & 0o777, 0o700);
    assert.ok(!result.log.includes("permitrootlogin"), "sshd -T output stays out of the log");
  });

  it("keys, tokens, and the App key never appear in job.json, the log, app.json, process arguments, or unsealed requests", async () => {
    register();
    const result = await setup();
    ok(result);
    const key = (repo().secret("DEPLOY_SSH_KEY") ?? "").split("\n").slice(1, -2);
    assert.ok(key.length > 3);
    const registration = fs.readFileSync(appPaths(env.paths, "words").registration, "utf8");
    const bodies = JSON.stringify(github.requests.map((request) => [request.path, request.query, request.body]));
    const everything = [result.file, result.log, registration, bodies, keys(), ...fake.calls, ...fake.logs].join("\n");
    for (const secret of [...key, ...github.tokens.keys(), "PRIVATE KEY"]) assert.ok(!everything.includes(secret), secret.slice(0, 12));
  });

  it("interrupted at every GitHub call, before or after it took effect, then repeated: one pull request and a matching key; the key in the secret is always valid", async () => {
    // First without, then with an old key that must stay valid.
    for (const existing of [false, true]) {
      let total = Number.POSITIVE_INFINITY;
      for (let stop = 1; stop <= total; stop += 1) {
        for (const applied of [false, true]) {
          fs.rmSync(env.paths.apps, { recursive: true, force: true });
          fs.rmSync(env.paths.deployAuthorizedKeys, { force: true });
          github.repos.delete(REPO);
          repo().push({ "package.json": "{}\n", "src/index.js": "// code\n" });
          register();
          if (existing) {
            ok(await setup());
            repo().refs.delete(BRANCH);
            repo().pulls.length = 0;
          }
          const old = secretKey();
          let count = 0;
          ctx.fetch = async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
            count += 1;
            if (count === stop && !applied) throw new TypeError("fetch failed");
            const response = await github.fetch(url, init);
            if (count === stop) throw new TypeError("fetch failed");
            return response;
          };
          const where = `call ${stop}, ${applied ? "after" : "before"} it took effect, ${existing ? "repeated" : "first"} setup`;
          const first = await setup();
          ctx.fetch = github.fetch;
          if (count < stop) {
            total = Math.min(total, count);
            continue;
          }
          refused(first, /Aman dijalankan lagi/);
          const now = secretKey();
          if (now !== null) assert.ok(allowed().includes(now ?? ""), `${where}: the key in the secret is not valid`);
          if (now === old && old !== null) assert.ok(allowed().includes(old ?? ""), `${where}: the old key was revoked`);
          ok(await setup());
          assertReady();
        }
      }
      assert.ok(total >= 15 && total < 40, `number of calls: ${total}`);
    }
  });

  it("empty, archived, not allowed, or missing permission: fails before authorized_keys or GitHub changes", async () => {
    register();
    register("lain", 4501);
    fs.writeFileSync(env.paths.deployAuthorizedKeys, "key-lain deploy-lain\n");
    const before = keys();
    const untouched = () => {
      assert.equal(keys(), before);
      assert.equal(repo().secrets.size + repo().pulls.length, 0);
      assert.equal(readAppOrigin(env.paths, "words").repo, null);
    };
    refused(await setup(MANIFEST, "words", 8), /contoh\/lain masih kosong. Push kode aplikasi dahulu/);
    refused(await setup(MANIFEST, "words", 99), /belum diizinkan/);
    untouched();
    fakeInfo().archived = true;
    refused(await setup(), /diarsipkan/);
    untouched();
    fakeInfo().archived = false;
    for (const permission of ["contents", "workflows", "secrets", "pull_requests"]) {
      const level = github.granted[permission] ?? "";
      github.granted[permission] = "read";
      refused(await setup(), /belum mendapat semua izin/);
      untouched();
      github.granted[permission] = level;
    }
  });

  it("permission revoked just as the first secret is sent: the new key is dropped again", async () => {
    register();
    github.hook = ({ method }) => (method === "PUT" ? answer(403, { message: "Resource not accessible by integration" }) : undefined);
    refused(await setup(), /not accessible/);
    assert.deepEqual(allowed(), []);
    // Unclear answer: the key may have arrived, so it stays valid.
    github.hook = ({ method }) => (method === "PUT" ? answer(502, {}) : undefined);
    refused(await setup(), /Aman dijalankan lagi/);
    assert.equal(allowed().length, 1);
    github.hook = () => undefined;
    ok(await setup());
    assertReady();
  });

  it("existing DEPLOY_* secrets without a binding: refused naming github-link; a repository of another app: refused", async () => {
    register();
    for (const name of ["DEPLOY_SSH_KEY", "DEPLOY_HOST"]) {
      repo().secrets.clear();
      repo().secrets.set(name, { encrypted_value: "milik orang", key_id: "x" });
      const result = await setup();
      refused(result, LINK);
      assert.ok(result.error?.includes(name));
      assert.equal(repo().secrets.get(name)?.encrypted_value, "milik orang");
      assert.equal(keys(), "");
    }
    register("lain", 4501);
    writeAppOrigin(env.paths, "lain", { repo: { id: REPO, fullName: NAME } });
    refused(await setup(), /sudah dipakai aplikasi "lain"/);
    assert.equal(keys(), "");
  });

  it("DEPLOY_* secrets the owner added after the binding: neither overwritten nor deleted, until github-link allows it", async () => {
    const theirs = { encrypted_value: "milik orang", key_id: "x" };
    const origin = { repo: { id: REPO } };
    assert.equal((await call({ op: "app-register", name: "words", port: 4500, key: false, origin })).ok, true);
    assert.equal(readAppOrigin(env.paths, "words").repo?.id, REPO);
    for (const name of THREE) {
      repo().secrets.clear();
      repo().secrets.set(name, theirs);
      const result = await setup();
      refused(result, LINK);
      assert.ok(result.error?.includes(name));
      const rotated = await call({ op: "app-rotate-key", name: "words" });
      assert.equal(rotated.ok, false);
      assert.match(String(rotated.error), LINK);
      assert.deepEqual([...repo().secrets], [[name, theirs]]);
      assert.equal(keys(), "");
      assert.equal(repo().pulls.length, 0);
    }
    repo().secrets.clear();
    repo().organizationSecrets = ["DEPLOY_HOST"];
    refused(await setup(), /DEPLOY_HOST \(milik organisasi\)/);
    repo().organizationSecrets = null;

    for (const name of THREE) repo().secrets.set(name, theirs);
    const { log } = await job({ type: "app-remove", target: "words", args: { purge: true, removeSecrets: true } });
    assert.match(log, /^! Secret DEPLOY_SSH_KEY, DEPLOY_HOST, DEPLOY_HOST_KEY .*dibiarkan/m);
    assert.deepEqual([...repo().secrets.values()], [theirs, theirs, theirs]);

    register();
    assert.equal(await main(["github-link", "words", NAME], ctx), 0);
    ok(await setup());
    assertReady();
    ok(await job({ type: "app-remove", target: "words", args: { purge: true, removeSecrets: true } }));
    assert.deepEqual(secretNames(), []);
  });

  it("a command in a refusal ends its line, and never the message: a full stop after it would be copied along", async () => {
    const lines = (/** @type {unknown} */ error) => String(error).split("\n");
    /** @param {unknown} error @param {string} command */
    const copyable = (error, command) => {
      assert.ok(lines(error).slice(0, -1).some((line) => line.endsWith(command)), String(error));
      assert.equal(String(error).split(command).length, 2);
    };
    register();
    writeAppOrigin(env.paths, "words", { repo: { id: REPO, fullName: NAME } });
    repo().secrets.set("DEPLOY_HOST", { encrypted_value: "milik orang", key_id: "x" });
    const link = "sudo shiplite github-link words contoh/words";
    const result = await setup();
    copyable(result.error, link);
    // The panel finds the command with this pattern, which does not cross lines (panel/web/src/lib/repo-setup.ts).
    const panel = /sudah memiliki secret (.+) yang bukan dari sambungan ini; .*?(sudo shiplite github-link \S+ \S+)/;
    assert.deepEqual(panel.exec(result.error ?? "")?.slice(1), ["DEPLOY_HOST", link]);
    assert.ok(result.log.includes(`✗ ${result.error}\n`));

    const rotated = await call({ op: "app-rotate-key", name: "words" });
    copyable(rotated.error, link);
    copyable(rotated.error, "sudo shiplite register words --rotate-key");
    assert.doesNotMatch(String(rotated.error), /\.\./);

    writeAppOrigin(env.paths, "words", { repo: { id: 8, fullName: "contoh/lain" } });
    copyable((await setup()).error, link);
  });

  it("github-link alone does not make the present secrets ours: removal keeps them", async () => {
    register();
    repo().secrets.set("DEPLOY_HOST", { encrypted_value: "milik orang", key_id: "x" });
    assert.equal(await main(["github-link", "words", NAME], ctx), 0);
    const { log } = await job({ type: "app-remove", target: "words", args: { purge: true, removeSecrets: true } });
    assert.match(log, /^! Secret DEPLOY_HOST .*dibiarkan/m);
    assert.ok(!fake.logs.some((line) => line.includes("menghapus secret")), "the journal claims no deletion");
    assert.deepEqual(secretNames(), ["DEPLOY_HOST"]);
  });

  it("a secret GitHub refused to store is not counted as ours; one whose answer was lost is", async () => {
    register();
    github.hook = (request) => (request.method === "PUT" && request.path.endsWith("/DEPLOY_HOST") ? answer(403, { message: "ditolak" }) : undefined);
    refused(await setup(), /ditolak/);
    github.hook = () => undefined;
    assert.deepEqual(secretNames(), ["DEPLOY_SSH_KEY"]);
    repo().secrets.set("DEPLOY_HOST", { encrypted_value: "milik orang", key_id: "x" });
    const result = await setup();
    refused(result, LINK);
    assert.doesNotMatch(result.error ?? "", /DEPLOY_SSH_KEY/);
    assert.equal(repo().secrets.get("DEPLOY_HOST")?.encrypted_value, "milik orang");
    repo().secrets.delete("DEPLOY_HOST");

    ctx.fetch = async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      const response = await github.fetch(url, init);
      if (init.method === "PUT" && url.endsWith("/DEPLOY_HOST")) throw new TypeError("fetch failed");
      return response;
    };
    refused(await setup(), /Aman dijalankan lagi/);
    ctx.fetch = github.fetch;
    ok(await setup());
    assertReady();
  });

  it("DEPLOY_* organisation secrets count like repository secrets; no access to that list is not an obstacle", async () => {
    register();
    repo().organizationSecrets = [...Array.from({ length: 100 }, (_, i) => `LAIN_${i}`), "DEPLOY_HOST"];
    const result = await setup();
    refused(result, LINK);
    assert.match(result.error ?? "", /DEPLOY_HOST \(milik organisasi\)/);
    assert.equal(keys(), "");
    assert.equal((await call({ op: "app-register", name: "kedua", port: 4501, key: false, origin: { repo: { id: REPO } } })).ok, true);
    assert.equal(readAppOrigin(env.paths, "kedua").repo, null);
    assert.equal(await main(["github-link", "words", NAME], ctx), 0);
    ok(await setup());
    assertReady();

    github.repos.delete(REPO);
    repo().push({ "package.json": "{}\n", "src/index.js": "// code\n" });
    writeAppOrigin(env.paths, "words", { repo: null });
    repo().organizationSecrets = [];
    const at = (/** @type {any} */ request) => request.path.endsWith("/actions/organization-secrets");
    github.hook = (request) => (at(request) ? answer(403, { message: "API rate limit exceeded" }) : undefined);
    refused(await setup(), /Aman dijalankan lagi/);
    github.hook = (request) => (at(request) ? answer(403, { message: "Resource not accessible by integration" }) : undefined);
    ok(await setup());
  });

  it("repository of a personal account: organisation secrets are never requested, GitHub refuses that with 422", async () => {
    assert.equal((await call({ op: "app-register", name: "kata", port: 4501, key: false, origin: { repo: { id: REPO } } })).ok, true);
    assert.equal(readAppOrigin(env.paths, "kata").repo?.id, REPO);
    assert.equal(github.requests.some((request) => request.path.endsWith("/actions/organization-secrets")), false);
  });

  it("a bound app cannot be moved to another repository from the panel", async () => {
    register();
    writeAppOrigin(env.paths, "words", { repo: { id: 8, fullName: "contoh/lain" } });
    refused(await setup(), LINK);
    assert.equal(keys(), "");
    assert.equal(readAppOrigin(env.paths, "words").repo?.id, 8);
  });

  it("branch with someone else's commit: stops before the keys change, no force-push", async () => {
    register();
    ok(await setup());
    const before = keys();
    const theirs = repo().push({ "deploy.json": "{}\n" }, BRANCH);
    refused(await setup(), /commit yang tidak dikenal/);
    assert.equal(repo().refs.get(BRANCH), theirs);
    assert.equal(keys(), before);
  });

  it("changed input: a new commit on the same branch and pull request; no change means no new commit", async () => {
    register();
    ok(await setup());
    const first = repo().refs.get(BRANCH) ?? "";
    ok(await setup());
    assert.equal(repo().refs.get(BRANCH), first);
    repo().push({ "src/index.js": "// new\n" });
    ok(await setup());
    assert.equal(repo().refs.get(BRANCH), first, "other changes on the default branch need no new commit");
    ok(await setup({ ...MANIFEST, domains: ["baru.example.com"] }));
    assert.notEqual(repo().refs.get(BRANCH), first);
    // Both parents: the pull request then shows only the two files, without a force-push.
    assert.deepEqual(repo().commits.get(repo().refs.get(BRANCH) ?? "")?.parents, [first, repo().refs.get("main")]);
    assert.match(repo().files(BRANCH)["deploy.json"] ?? "", /baru\.example\.com/);
    assert.equal(repo().pulls.length, 1);
    assert.match(repo().pulls[0].body, /baru\.example\.com/);
  });

  it("changed input, interrupted while the branch moves: the repeat still recognises the branch as ours", async () => {
    register();
    const changed = { ...MANIFEST, domains: ["baru.example.com"] };
    for (const applied of [false, true]) {
      github.repos.delete(REPO);
      repo().push({ "index.html": "x" });
      ok(await setup());
      ctx.fetch = async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
        const moving = init.method === "PATCH" && url.includes("/git/refs/");
        const response = moving && !applied ? undefined : await github.fetch(url, init);
        if (moving || response === undefined) throw new TypeError("fetch failed");
        return response;
      };
      refused(await setup(changed), /Aman dijalankan lagi/);
      ctx.fetch = github.fetch;
      ok(await setup(changed));
      assert.match(repo().files(BRANCH)["deploy.json"] ?? "", /baru\.example\.com/);
      assert.equal(repo().pulls.length, 1);
    }
  });

  it("pull request closed without merging: a repeat opens a new one", async () => {
    register();
    ok(await setup());
    repo().pulls[0].state = "closed";
    ok(await setup());
    assert.deepEqual(repo().pulls.map((pull) => pull.state), ["closed", "open"]);
  });

  it("merged, then the files were deleted: a new pull request from the current default branch", async () => {
    register();
    ok(await setup());
    repo().merge(repo().pulls[0], "2026-11-24T11:00:00Z");
    repo().push({ "deploy.json": null, [WORKFLOW]: null, "src/index.js": "// more\n" });
    ok(await setup());
    assert.deepEqual(repo().pulls.map((pull) => pull.state), ["closed", "open"]);
    assert.equal(repo().files(BRANCH)["src/index.js"], "// more\n");
    assert.equal(repo().files(BRANCH)["deploy.json"], TEXT);
  });

  it("an existing deploy.json is not overwritten; both files present: no pull request, secrets are still stored", async () => {
    register();
    const theirs = JSON.stringify({ ...MANIFEST, domains: ["milik.example.com"] });
    repo().push({ "deploy.json": theirs });
    ok(await setup());
    assert.equal(repo().files(BRANCH)["deploy.json"], theirs);
    assert.ok(!repo().pulls[0].body.includes("- `deploy.json`"));
    assert.doesNotMatch(repo().pulls[0].body, /words\.example\.com/, "the domain in the panel's input is not the one that will be deployed");

    github.repos.delete(REPO);
    repo().push({ "deploy.json": theirs, [WORKFLOW]: callerWorkflow("main") });
    const result = await setup();
    ok(result);
    assert.match(result.log, /tidak ada pull request/);
    assert.equal(repo().pulls.length, 0);
    assert.deepEqual([...repo().refs.keys()], ["main"]);
    assert.deepEqual(allowed(), [secretKey()]);
  });

  it("an existing deploy.json for another name or port, or one that cannot be read: refused before anything changes", async () => {
    register();
    for (const [content, pattern] of /** @type {[string, RegExp][]} */ ([
      [JSON.stringify({ ...MANIFEST, name: "lain" }), /name: "lain", seharusnya "words"/],
      [JSON.stringify({ ...MANIFEST, port: 4600 }), /port: 4600, seharusnya 4500/],
      [JSON.stringify({ ...MANIFEST, port: undefined }), /port: tidak diisi, seharusnya 4500/],
      [JSON.stringify({ name: "\u001b[2J\n✓ palsu" }), /name: .*seharusnya "words"/],
      ["null", /name: tidak diisi/],
      ["{", /bukan JSON yang valid/],
      [`{"name":"words","x":"${"a".repeat(300 * 1024)}"}`, /terlalu besar/],
    ])) {
      repo().push({ "deploy.json": content });
      const result = await setup();
      refused(result, pattern);
      assert.ok(!result.log.includes("\u001b") && !/^✓ palsu/m.test(result.log));
      assert.equal(keys(), "");
      assert.equal(repo().secrets.size + repo().pulls.length, 0);
      assert.equal(readAppOrigin(env.paths, "words").repo, null);
    }
    // A static app has no port.
    register("situs", 4501);
    const site = { name: "situs", type: "static", domains: ["situs.example.com"], package: ["dist"], root: "dist" };
    repo().push({ "deploy.json": JSON.stringify(site) });
    ok(await setup(site, "situs"));
  });

  it("an existing deploy.yml that does not use Shiplite: warned about, and the pull request does not promise a deployment", async () => {
    register();
    const theirs = "name: Deploy\non: push\njobs:\n  a:\n    # uses: dodi345/shiplite/.github/workflows/deploy.yml@v0\n    uses: contoh/lain/.github/workflows/deploy.yml@v1\n";
    repo().push({ [WORKFLOW]: theirs });
    const result = await setup();
    ok(result);
    assert.match(result.log, /^! .*deploy\.yml.*tidak memakai Shiplite/m);
    const { body } = repo().pulls[0];
    assert.doesNotMatch(body, /langsung di-deploy|juga men-deploy/);
    assert.match(body, /belum men-deploy/);
    assert.equal(repo().files(BRANCH)[WORKFLOW], theirs);
    repo().push({ "deploy.json": TEXT });
    const both = await setup();
    ok(both);
    assert.match(both.log, /^! .*deploy\.yml.*tidak memakai Shiplite/m);
    assert.doesNotMatch(both.log, /Jalankan ulang workflow/);
    // Added by hand to a workflow of their own: that one does deploy.
    repo().push({ [WORKFLOW]: `${theirs}  b:\n    uses: "dodi345/shiplite/.github/workflows/deploy.yml@v0"\n` });
    assert.doesNotMatch((await setup()).log, /tidak memakai Shiplite/);
  });

  it("a workflow that already uses Shiplite but not only on push to the default branch: deploy.json is not proposed", async () => {
    register();
    const ours = callerWorkflow("main");
    const jobs = ours.slice(ours.indexOf("jobs:"));
    const push = "on:\n  push:\n    branches: ['main']\n";
    /** @type {[string, string][]} */
    const early = [
      ["any push", `on: push\n${jobs}`],
      ["list", `on: [push, pull_request]\n${jobs}`],
      ["every branch", `on:\n  push:\n${jobs}`],
      ["other branch", ours.replace("['main']", "['shiplite/setup']")],
      ["pattern", ours.replace("['main']", "['**']")],
      ["one more branch", ours.replace("['main']", "['main', 'shiplite/*']")],
      ["one more event", `${push}  pull_request:\n${jobs}`],
      ["tags", `${push}    tags: ['*']\n${jobs}`],
      ["quoted key", `${push}"on": push\n${jobs}`],
      ["second key", `${push}on: push\n${jobs}`],
      ["one mapping", `{on: push, jobs: {a: {uses: x}}}\n${jobs}`],
      ["no trigger", jobs],
      ["another spelling of the call", "on: push\njobs: {a: {'uses': 'Dodi345/shiplite/.github/workflows/deploy.yml@v0'}}\n"],
    ];
    for (const [label, text] of early) {
      for (const file of [WORKFLOW, ".github/workflows/ci.yaml"]) {
        github.repos.delete(REPO);
        repo().push({ "package.json": "{}\n", [file]: text });
        const result = await setup();
        refused(result, /sebelum pull request digabungkan/);
        assert.ok(result.error?.includes(file), label);
        assert.match(result.error ?? "", /Tambahkan deploy\.json sendiri ke branch main, .*hanya push dengan branches: \['main'\], lalu coba lagi$/);
        assert.equal(repo().secrets.size + repo().pulls.length, 0, label);
        assert.deepEqual([...repo().refs.keys()], ["main"], label);
        assert.equal(keys(), "", label);
        assert.equal(readAppOrigin(env.paths, "words").repo, null, label);
      }
    }

    // The template's own trigger, however it is quoted or commented, and beside other jobs.
    for (const text of [
      ours,
      ours.replaceAll("\n", "\r\n"),
      ours.replace("['main']", "[main]"),
      ours.replace("['main']", '["main"]  '),
      `# milik kami\nname: CI\n\npermissions:\n  contents: read\n\n${push}  # hanya main\n\n${jobs}  tes:\n    runs-on: ubuntu-latest\n`,
    ]) {
      github.repos.delete(REPO);
      fs.rmSync(env.paths.apps, { recursive: true, force: true });
      register();
      repo().push({ "package.json": "{}\n", [WORKFLOW]: text });
      ok(await setup());
      assert.equal(repo().files(BRANCH)["deploy.json"], TEXT);
    }

    // With deploy.json already on the default branch, the pull request brings no new build command.
    github.repos.delete(REPO);
    fs.rmSync(env.paths.apps, { recursive: true, force: true });
    register();
    repo().push({ "deploy.json": TEXT, [WORKFLOW]: `on: push\n${jobs}` });
    ok(await setup());
    // A workflow that does not use Shiplite may start whenever it likes.
    github.repos.delete(REPO);
    fs.rmSync(env.paths.apps, { recursive: true, force: true });
    register();
    repo().push({ "a.txt": "a", ".github/workflows/ci.yml": "on: push\njobs: {}\n", ".github/workflows/uji.sh": `on: push\n${jobs}` });
    ok(await setup());
  });

  it("the trigger of an existing workflow is compared with the real default branch", async () => {
    register();
    fakeInfo().default_branch = "rilis/v1*";
    github.repos.delete(REPO);
    repo().push({ "a.txt": "a", [WORKFLOW]: callerWorkflow("main") }, "rilis/v1*");
    refused(await setup(), /sebelum pull request digabungkan/);
    repo().push({ [WORKFLOW]: callerWorkflow("rilis/v1*") }, "rilis/v1*");
    ok(await setup());
  });

  it("symlink, submodule, or a file in place of a folder: refused before anything changes", async () => {
    register();
    const link = { ...repo().blob("/etc/passwd"), mode: "120000" };
    const module = { mode: "160000", type: "commit", sha: "a".repeat(40) };
    for (const [file, entry] of /** @type {[string, any][]} */ ([
      ["deploy.json", link],
      ["deploy.json", module],
      ["deploy.json/isi.txt", "x"],
      [WORKFLOW, link],
      [".github", link],
      [".github", "berkas biasa"],
      [".github/workflows", module],
    ])) {
      repo().push({ [file]: entry });
      refused(await setup(), /bukan (berkas|folder) biasa/);
      assert.equal(keys(), "");
      assert.equal(repo().secrets.size, 0);
      repo().push({ [file]: null });
    }
  });

  it("workflow content always comes from the engine template; other fields in args are rejected", async () => {
    register();
    const request = { op: "job-start", type: "github-setup", name: "words" };
    for (const args of [
      { repo: REPO, manifest: MANIFEST, workflow: "on: push" },
      { repo: REPO, manifest: MANIFEST, branch: "main" },
      { repo: String(REPO), manifest: MANIFEST },
      { repo: REPO, manifest: TEXT },
      { repo: REPO, manifest: [] },
      { repo: REPO, manifest: null },
      { manifest: MANIFEST },
      undefined,
    ]) {
      assert.equal((await call({ ...request, args })).ok, false, JSON.stringify(args));
    }
    assert.equal((await call({ ...request, name: "panel", args: { repo: REPO, manifest: MANIFEST } })).ok, false);
    assert.deepEqual(github.requests, []);
  });

  it("deploy.json from the panel: name, port, conflicts, and unknown fields are checked before GitHub is contacted", async () => {
    register();
    register("lain", 4501);
    for (const [manifest, pattern] of /** @type {[any, RegExp][]} */ ([
      [{ ...MANIFEST, name: "lain" }, /name: harus "words"/],
      [{ ...MANIFEST, port: 4700 }, /port: harus 4500/],
      [{ ...MANIFEST, port: 4501 }, /4501/],
      [{ ...MANIFEST, port: undefined }, /port: wajib/],
      [{ ...MANIFEST, jahat: 1 }, /jahat: field tidak dikenal/],
      [{ ...MANIFEST, start: ["sh", "-c", "x"] }, /start/],
      [{ ...MANIFEST, required_env: Array.from({ length: 10_000 }, (_, i) => `NAMA_${i}`) }, /64 KB/],
      [{ ...MANIFEST, "\u001b[2J\nforged": 1 }, /field tidak dikenal/],
    ])) {
      const result = await setup(manifest);
      refused(result, pattern);
      assert.ok(!result.log.includes("\u001b") && !result.log.includes("\nforged"));
    }
    assert.deepEqual(github.requests, []);
    assert.equal(keys(), "");
  });

  it("default branch 'master' is written to the workflow; odd branch names are encoded; a renamed repository is found by id", async () => {
    register();
    for (const branch of ["master", "rilis/ü #1'%2F"]) {
      github.repos.delete(REPO);
      fakeInfo().default_branch = branch;
      repo().push({ "index.html": "x" }, branch);
      ok(await setup());
      assert.equal(repo().files(BRANCH)[WORKFLOW], callerWorkflow(branch));
      assert.equal(repo().pulls[0].base.ref, branch);
    }
    // "${{" in a branch name is a GitHub expression: refused before anything changes.
    const before = keys();
    fakeInfo().default_branch = "a${{x}}";
    repo().push({ "index.html": "x" }, "a${{x}}");
    refused(await setup(), /nama branch tidak valid/);
    assert.equal(keys(), before);

    fakeInfo().default_branch = "master";
    github.repos.delete(REPO);
    repo().push({ "index.html": "x" }, "master");
    github.oldNames.set(NAME, REPO);
    fakeInfo().full_name = "contoh/kata";
    ok(await setup());
    assert.deepEqual(readAppOrigin(env.paths, "words").repo, { id: REPO, fullName: "contoh/kata" });
  });

  it("DEPLOY_PORT only when SSH is not on port 22, and a leftover is deleted once it is back on 22", async () => {
    register();
    ssh = 2222;
    ok(await setup());
    assert.equal(repo().secret("DEPLOY_PORT"), "2222");
    ssh = 22;
    ok(await setup());
    assert.deepEqual(secretNames(), THREE);
  });

  it("a DEPLOY_PORT that Shiplite did not set is kept and logged, also on removal", async () => {
    register();
    writeAppOrigin(env.paths, "words", { repo: { id: REPO, fullName: NAME } });
    for (const port of [22, 2222]) {
      ssh = port;
      repo().secrets.set("DEPLOY_PORT", { encrypted_value: "22022", key_id: "x" });
      const result = await setup();
      ok(result);
      assert.match(result.log, /^! Secret DEPLOY_PORT .*tidak diubah/m);
      assert.equal((await call({ op: "app-rotate-key", name: "words" })).ok, true);
      assert.equal(repo().secrets.get("DEPLOY_PORT")?.encrypted_value, "22022");
    }
    const result = await job({ type: "app-remove", target: "words", args: { purge: true, removeSecrets: true } });
    assert.match(result.log, /^✓ Secret DEPLOY_SSH_KEY, DEPLOY_HOST, DEPLOY_HOST_KEY di contoh\/words dihapus$/m);
    assert.match(result.log, /^! Secret DEPLOY_PORT .*dibiarkan/m);
    assert.deepEqual(secretNames(), ["DEPLOY_PORT"]);
  });

  it("a DEPLOY_PORT whose storing was interrupted is still known as ours", async () => {
    for (const applied of [false, true]) {
      fs.rmSync(env.paths.apps, { recursive: true, force: true });
      github.repos.delete(REPO);
      repo().push({ "package.json": "{}\n" });
      register();
      ssh = 2222;
      ctx.fetch = async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
        const hit = init.method === "PUT" && url.endsWith("/DEPLOY_PORT");
        if (!hit || applied) {
          const response = await github.fetch(url, init);
          if (!hit) return response;
        }
        throw new TypeError("fetch failed");
      };
      refused(await setup(), /Aman dijalankan lagi/);
      ctx.fetch = github.fetch;
      ssh = 22;
      ok(await setup());
      assert.deepEqual(secretNames(), THREE);
    }
  });

  it("unknown server address: fails before GitHub is contacted", async () => {
    register();
    ctx.detectIp = async () => Promise.reject(new Error("x"));
    refused(await setup(), /alamat IP server/);
    assert.deepEqual(github.requests, []);
  });

  it("app busy in another process: refused without changing anything", async () => {
    register();
    const free = holdLock(appPaths(env.paths, "words").lock, "deploy");
    refused(await setup(), /sedang di-deploy/);
    free();
    assert.equal(keys(), "");
  });

  it("rate limits and 5xx errors: the message says that running it again is safe", async () => {
    register();
    for (const response of [() => answer(503, {}), () => answer(429, { message: "rate limit" }, { "retry-after": "120" })]) {
      github.hook = ({ path: url }) => (url.endsWith("/git/trees") ? response() : undefined);
      refused(await setup(), /Aman dijalankan lagi/);
    }
    github.hook = () => undefined;
    ok(await setup());
    assertReady();
  });

  it("the agent's SHIPLITE_GITHUB_API reaches only the units of jobs that use GitHub", async () => {
    register();
    const started = async (/** @type {any} */ request) => {
      fs.rmSync(env.paths.jobs, { recursive: true, force: true });
      fake.calls.length = 0;
      await startJob(ctx, { target: "words", actor: "budi", ...request });
      return fake.calls.find((line) => line.startsWith("systemd-run ")) ?? "";
    };
    const request = { type: "github-setup", args: { repo: REPO, manifest: MANIFEST } };
    assert.doesNotMatch(await started(request), /setenv/);
    process.env.SHIPLITE_GITHUB_API = "https://github.example.com";
    try {
      assert.match(await started(request), / --setenv=SHIPLITE_GITHUB_API=https:\/\/github\.example\.com -- /);
      assert.match(await started({ type: "app-remove", args: { purge: true } }), /--setenv=SHIPLITE_GITHUB_API=/);
      assert.doesNotMatch(await started({ type: "backup-now" }), /setenv/);
    } finally {
      delete process.env.SHIPLITE_GITHUB_API;
    }
  });
});

describe("sshPort", () => {
  /** @param {string} sshd @param {string} socket @param {string} ss */
  const port = (sshd, socket, ss) =>
    sshPort(fakeSystem({ runHook: (cmd) => ({ status: 0, stderr: "", stdout: { sshd, systemctl: socket, ss }[cmd] ?? "" }) }).sys);
  const line = (/** @type {string} */ address, process = "sshd") => `LISTEN 0 128 ${address} 0.0.0.0:* users:(("${process}",pid=1,fd=3))\n`;

  it("configured and actually listened on; ssh.socket is read too; unknown = 22", () => {
    assert.equal(port("port 22\n", "", line("0.0.0.0:22")), 22);
    assert.equal(port("port 2222\n", "", line("0.0.0.0:2222")), 2222);
    assert.equal(port("port 22\nport 2222\n", "", line("0.0.0.0:22") + line("[::]:2222")), 22);
    // ssh.socket moved to 2200: sshd -T still says 22, and systemd is the listener.
    assert.equal(port("port 22\n", "0.0.0.0:2200 (Stream)\n[::]:2200 (Stream)\n", line("0.0.0.0:2200", "systemd")), 2200);
    // A port forwarded by an SSH session is not the SSH port.
    assert.equal(port("port 2222\n", "", line("0.0.0.0:1080") + line("127.0.0.1:22") + line("0.0.0.0:2222")), 2222);
    assert.equal(port("", "", ""), 22);
  });
});

describe("app-register with key and origin", () => {
  const origin = { language: "node", framework: "next", repo: { id: REPO, fullName: "palsu/nama" } };
  const request = { op: "app-register", name: "words", port: 4500, key: false, origin };

  it("without a key: name and port reserved, authorized_keys unchanged, repository as GitHub names it", async () => {
    const { ok: done, data, error } = await call(request);
    assert.equal(done, true, error);
    assert.deepEqual(Object.keys(data).sort(), ["host", "hostKey", "name", "port"]);
    assert.deepEqual([data.host, data.port], [IP, 4500]);
    assert.equal(keys(), "");
    assert.deepEqual(readAppOrigin(env.paths, "words"), { language: "node", framework: "next", repo: { id: REPO, fullName: NAME } });
    assert.match(String((await call({ ...request, name: "lain", origin: null })).error), /4500 sudah dipesan/);
    ok(await setup());
    assertReady();
  });

  it("repository not allowed, archived, or used by another app: the app is not registered", async () => {
    const attempt = async (/** @type {any} */ over, /** @type {RegExp} */ pattern) => {
      const response = await call({ ...request, ...over });
      assert.equal(response.ok, false);
      assert.match(String(response.error), pattern);
      assert.equal(isRegistered(env.paths, "words"), false);
    };
    await attempt({ origin: { repo: { id: 99 } } }, /belum diizinkan/);
    await attempt({ origin: { repo: { id: "7" } } }, /ID repositori/);
    await attempt({ origin: { repo: {} } }, /ID repositori/);
    await attempt({ origin: { language: "cobol" } }, /language tidak valid/);
    await attempt({ origin: [] }, /origin/);
    await attempt({ key: "false" }, /key harus/);
    fakeInfo().archived = true;
    await attempt({}, /diarsipkan/);
    fakeInfo().archived = false;
    register("lain", 4501);
    writeAppOrigin(env.paths, "lain", { repo: { id: REPO, fullName: NAME } });
    await attempt({}, /sudah dipakai aplikasi "lain"/);
  });

  it("repository with its own secrets: app registered unbound, github-setup refuses, github-link unblocks it", async () => {
    repo().secrets.set("DEPLOY_SSH_KEY", { encrypted_value: "milik orang", key_id: "x" });
    assert.equal((await call(request)).ok, true);
    assert.equal(readAppOrigin(env.paths, "words").repo, null);
    refused(await setup(), LINK);
    assert.equal(await main(["github-link", "words", "Contoh/Words"], ctx), 0);
    ok(await setup());
    assertReady();
  });

  it("the journal names the repository, also when the app is registered unbound", async () => {
    assert.equal((await call(request)).ok, true);
    assert.ok(fake.logs.includes("[agent] app-register words: repositori 7 contoh/words oleh budi"), fake.logs.join("\n"));
    github.contents(8).push({ a: "b" });
    github.contents(8).secrets.set("DEPLOY_SSH_KEY", { encrypted_value: "milik orang", key_id: "x" });
    assert.equal((await call({ ...request, name: "lain", port: 4501, origin: { repo: { id: 8 } } })).ok, true);
    assert.equal(readAppOrigin(env.paths, "lain").repo, null);
    assert.ok(fake.logs.includes("[agent] app-register lain: repositori 8 contoh/lain, belum dihubungkan karena sudah memiliki secret DEPLOY_* oleh budi"), fake.logs.join("\n"));
    assert.equal((await call({ op: "app-register", name: "tiga", port: 4502, origin: { language: "node" } })).ok, true);
    assert.ok(fake.logs.includes("[agent] app-register tiga oleh budi"));
  });

  it("two simultaneous registrations for the same repository: only one succeeds", async () => {
    const both = await Promise.all([call(request), call({ ...request, name: "kedua", port: 4501 })]);
    assert.deepEqual(both.map((response) => response.ok).sort(), [false, true]);
  });
});

describe("github-link", () => {
  const link = (/** @type {string[]} */ ...args) => main(["github-link", ...args], ctx);

  it("checks access, stores the binding, can move it, and writes nothing to GitHub", async () => {
    register();
    register("lain", 4501);
    assert.equal(await link("words", NAME), 0);
    assert.deepEqual(readAppOrigin(env.paths, "words").repo, { id: REPO, fullName: NAME });
    assert.equal(await link("lain", NAME), 1);
    assert.match(fake.logs.at(-1) ?? "", /sudah dipakai aplikasi "words"/);
    github.contents(8).push({ a: "b" });
    assert.equal(await link("words", "contoh/lain"), 0);
    assert.equal(readAppOrigin(env.paths, "words").repo?.id, 8);
    const moved = fake.logs.at(-1) ?? "";
    assert.match(moved, /contoh\/words, masih dapat men-deploy/);
    assert.match(moved, /sudo shiplite register words --rotate-key/);
    assert.equal(await link("words", "contoh/lain"), 0);
    assert.doesNotMatch(fake.logs.at(-1) ?? "", /masih dapat men-deploy/);
    assert.deepEqual(github.requests.filter(({ method, path: url }) => method !== "GET" && !url.endsWith("/access_tokens")), []);
    for (const args of [["words"], ["hantu", NAME], ["words", "contoh/tidak-ada"], ["words", "../x"], []]) assert.equal(await link(...args), 1, args.join(" "));
    fakeInfo().archived = true;
    assert.equal(await link("lain", NAME), 1);
  });

  it("is written to the journal with both repositories", async () => {
    register();
    github.contents(8).push({ a: "b" });
    assert.equal(await link("words", NAME), 0);
    assert.equal(await link("words", "contoh/lain"), 0);
    const lines = fake.calls.filter((line) => line.startsWith("logger "));
    assert.deepEqual(lines, [
      "logger -t shiplite -- [cli] github-link words: repositori 7 contoh/words",
      "logger -t shiplite -- [cli] github-link words: repositori 8 contoh/lain, sebelumnya 7 contoh/words",
    ]);
  });
});

describe("key rotation and app removal", () => {
  it("a key revoked meanwhile by a terminal rotation is not restored, and the error does not claim that the old key is valid", async () => {
    register();
    const { publicKey } = generateAppKey(ctx, "words");
    await addAppKey(ctx, "words", publicKey);
    assert.equal(await main(["register", "words", "--rotate-key"], ctx), 0);
    const terminal = allowed();
    await assert.rejects(keepOnlyAppKey(ctx, "words", publicKey), /diganti dari terminal/);
    assert.deepEqual(allowed(), terminal);

    writeAppOrigin(env.paths, "words", { repo: { id: REPO, fullName: NAME } });
    for (const run of [setup, async () => {
      const { ok: done, error } = await call({ op: "app-rotate-key", name: "words" });
      return { status: done ? "ok" : "failed", error };
    }]) {
      /** @type {(string | undefined)[]} */
      let latest = [];
      ctx.fetch = async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
        if (init.method === "PUT" && url.endsWith("/DEPLOY_HOST")) {
          assert.equal(await main(["register", "words", "--rotate-key"], ctx), 0);
          latest = allowed();
        }
        return github.fetch(url, init);
      };
      const result = await run();
      ctx.fetch = github.fetch;
      assert.equal(result.status, "failed");
      assert.match(result.error ?? "", /diganti dari terminal/);
      assert.doesNotMatch(result.error ?? "", /lama tetap berlaku|Aman dijalankan lagi/);
      assert.equal(latest.length, 1);
      assert.deepEqual(allowed(), latest);
    }
  });

  it("register --rotate-key on a bound app says that GitHub is unchanged and what to do, without contacting GitHub", async () => {
    register();
    assert.equal(await main(["register", "words", "--rotate-key"], ctx), 0);
    assert.doesNotMatch(fake.logs.at(-1) ?? "", /terhubung dengan/);
    writeAppOrigin(env.paths, "words", { repo: { id: REPO, fullName: NAME } });
    assert.equal(await main(["register", "words", "--rotate-key"], ctx), 0);
    const text = fake.logs.at(-1) ?? "";
    assert.match(text, /terhubung dengan contoh\/words.*belum berubah/);
    assert.match(text, /deployment gagal sampai DEPLOY_SSH_KEY/);
    assert.match(text, /dari panel/);
    assert.deepEqual(github.requests, []);
  });

  it("app-rotate-key on a bound app updates the secrets without sending the key to the panel", async () => {
    register();
    ok(await setup());
    const old = secretKey();
    const { data } = await call({ op: "app-rotate-key", name: "words" });
    assert.deepEqual(Object.keys(data).sort(), ["host", "hostKey", "name", "port"]);
    assert.equal(data.port, 4500);
    assert.notEqual(secretKey(), old);
    assert.deepEqual(allowed(), [secretKey()]);
    assert.ok(fake.logs.includes("[agent] app-rotate-key words oleh budi"));
  });

  it("the journal names the repository before a key is sent to it, and before its secrets are deleted", async () => {
    register();
    const sending = "[agent] app-rotate-key words: mengirim kunci ke repositori 7 contoh/words oleh budi";
    /** @type {string[]} */
    const seen = [];
    github.hook = (request) => {
      if (request.method === "PUT" || request.method === "DELETE") seen.push(fake.logs.filter((line) => /repositori 7 contoh\/words/.test(line)).at(-1) ?? "-");
      return request.method === "PUT" && seen.length === 5 ? answer(500, {}) : undefined;
    };
    const { id, log } = await setup();
    assert.equal(seen[0], `[job] ${id} github-setup words: repositori 7 contoh/words oleh budi`);
    assert.ok(fake.logs.some((line) => line.startsWith(`[job] ${id} github-setup words oleh budi: repositori 7`)));
    assert.doesNotMatch(log, /oleh budi/, "the line for the journal is not in the job log");
    assert.equal((await call({ op: "app-rotate-key", name: "words" })).ok, false);
    assert.equal(seen[3], sending);
    assert.equal(fake.logs.includes("[agent] app-rotate-key words oleh budi"), false);
    seen.length = 10;
    const removed = await job({ type: "app-remove", target: "words", args: { purge: true, removeSecrets: true } });
    ok(removed);
    assert.equal(seen[10], `[job] ${removed.id} app-remove words: menghapus secret DEPLOY_SSH_KEY, DEPLOY_HOST, DEPLOY_HOST_KEY di repositori 7 contoh/words oleh budi`);
  });

  it("GitHub fails during rotation: the old key stays valid and the cause is named", async () => {
    register();
    ok(await setup());
    const old = secretKey();
    for (const hook of [
      (/** @type {any} */ r) => (r.method === "PUT" ? answer(500, {}) : undefined),
      (/** @type {any} */ r) => (r.path.endsWith("/DEPLOY_HOST_KEY") ? answer(403, { message: "ditolak" }) : undefined),
      () => answer(401, { message: "Bad credentials" }),
    ]) {
      github.hook = hook;
      const response = await call({ op: "app-rotate-key", name: "words" });
      assert.equal(response.ok, false);
      assert.match(String(response.error), /yang lama tetap berlaku.*--rotate-key.*DEPLOY_SSH_KEY/s);
      assert.ok(allowed().includes(old ?? ""));
      github.hook = () => undefined;
      assert.ok(allowed().includes(secretKey() ?? ""));
    }
  });

  it("app-remove with removeSecrets deletes the four secrets; without it they stay; a GitHub failure does not block removal", async () => {
    const remove = (/** @type {any} */ args) => job({ type: "app-remove", target: "words", args });
    ssh = 2222;
    for (const [args, left] of /** @type {[any, number][]} */ ([[{ purge: true }, 4], [{ purge: true, removeSecrets: true }, 0]])) {
      github.repos.delete(REPO);
      repo().push({ a: "b" });
      repo().secrets.set("MILIK_SENDIRI", { encrypted_value: "x", key_id: "x" });
      register();
      ok(await setup());
      ok(await remove(args));
      assert.equal(isRegistered(env.paths, "words"), false);
      assert.equal(repo().secrets.size, left + 1);
    }
    github.repos.delete(REPO);
    repo().push({ a: "b" });
    register();
    ok(await setup());
    github.hook = () => answer(500, {});
    const result = await remove({ purge: true, removeSecrets: true });
    ok(result);
    assert.match(result.log, /^! Secret DEPLOY_\* di contoh\/words tidak dapat dihapus: /m);
    assert.equal(isRegistered(env.paths, "words"), false);
    assert.equal(allowed().length, 0);

    // Meanwhile bound to another app: the secrets are that app's now.
    github.hook = () => undefined;
    register("lain", 4501);
    writeAppOrigin(env.paths, "lain", { repo: { id: REPO, fullName: NAME } });
    assert.deepEqual(await removeRepoSecrets(ctx, "words", { id: REPO, fullName: NAME }, [...THREE, "DEPLOY_PORT"]), { deleted: [], kept: ["DEPLOY_SSH_KEY", "DEPLOY_HOST", "DEPLOY_HOST_KEY", "DEPLOY_PORT"] });
    writeAppOrigin(env.paths, "lain", { repo: null });

    // Nothing there to delete: the log does not claim a deletion.
    github.repos.delete(REPO);
    register();
    writeAppOrigin(env.paths, "words", { repo: { id: REPO, fullName: NAME } });
    const { id, log } = await remove({ purge: true, removeSecrets: true });
    assert.deepEqual(fake.logs.filter((line) => line.startsWith(`[job] ${id}`) && line.includes("menghapus")), []);
    assert.match(log, /Tidak ada secret DEPLOY_\* yang dihapus di contoh\/words/);
    assert.doesNotMatch(log, /✓ Secret/);
  });
});

describe("github-inspect", () => {
  it("guess, repository as GitHub names it, branch, and commit; read-only", async () => {
    const commit = repo().push({ "package.json": JSON.stringify({ dependencies: { astro: "^7" }, scripts: { build: "astro build" } }), "package-lock.json": "{}" });
    const { data, error } = await call({ op: "github-inspect", repo: REPO });
    assert.equal(error, undefined);
    assert.deepEqual([data.language, data.framework, data.repo, data.branch, data.commit], ["static", "astro", { id: REPO, fullName: NAME }, "main", commit]);
    assert.deepEqual([...github.tokens.values()].map((token) => token.permissions), [{ contents: "read", metadata: "read" }]);
    assert.deepEqual(fake.logs, []);
  });

  it("the database the repository asks for", async () => {
    repo().push({
      "package.json": JSON.stringify({ dependencies: { "@prisma/client": "^6" } }),
      "prisma/schema.prisma": 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n',
      ".env.example": "DATABASE_URL=postgres://app:example-not-a-password@localhost:5432/toko\n",
    });
    const { data, error } = await call({ op: "github-inspect", repo: REPO });
    assert.equal(error, undefined);
    assert.deepEqual(data.database, {
      engine: "postgres", name: "toko", variables: [{ name: "DATABASE_URL", part: "url", scheme: "postgres" }], evidence: "datasource di prisma/schema.prisma",
    });
    assert.doesNotMatch(JSON.stringify(data), /example-not-a-password/);
  });

  it("empty repository: commit null; an existing deploy.json and workflow are reported", async () => {
    const empty = await inspectRepo(ctx, 8);
    assert.deepEqual([empty.commit, empty.language], [null, "other"]);
    repo().push({ "deploy.json": TEXT, [WORKFLOW]: "name: x\n" });
    const { existing } = await inspectRepo(ctx, REPO);
    assert.deepEqual(existing, { deployJson: MANIFEST, deployJsonProblems: [], workflow: true });
  });

  it("truncated listing: root files are still read, with a warning", async () => {
    repo().push({ "a/1": "x", "a/2": "x", "go.mod": "module contoh\n\ngo 1.27\n", "main.go": "package main\n", "package.json": null });
    repo().treeLimit = 2;
    const result = await inspectRepo(ctx, REPO);
    assert.equal(result.language, "go");
    assert.ok(result.warnings.some(({ code }) => code === "tree-truncated"));
  });

  it("at most 20 files, none above 256 KB; symlinks and submodules are not read", async () => {
    /** @type {Record<string, any>} */
    const files = { "package.json": `{"x":"${"a".repeat(300 * 1024)}"}`, "deploy.json": { ...repo().blob("/etc/shadow"), mode: "120000" }, modul: { mode: "160000", type: "commit", sha: "b".repeat(40) } };
    for (let i = 0; i < 40; i += 1) files[`cmd/p${i}/main.go`] = "package main\n";
    for (const name of [".env.example", "vite.config.ts", "next.config.ts", "astro.config.mjs", "server.js", "index.js", "app.js", "main.js", "src/server.ts", "src/main.ts", "src/app.ts", "wsgi.py", "main.py", "app.py", "go.mod", "Cargo.toml", "pyproject.toml", "requirements.txt", ".nvmrc", "composer.json", "nama\u0007aneh.js"]) files[name] = `# ${name}\n`;
    repo().push(files);
    const result = await inspectRepo(ctx, REPO);
    const read = github.requests.filter(({ path: url }) => url.includes("/git/blobs/")).map(({ path: url }) => url.split("/").at(-1));
    assert.ok(read.length > 5 && read.length <= 20, String(read.length));
    for (const name of ["package.json", "deploy.json", "modul"]) assert.ok(!read.includes(repo().flat(repo().commits.get(repo().refs.get("main") ?? "")?.tree ?? "").get(name)?.sha), name);
    assert.equal(result.existing.deployJson, null);
    assert.ok(result.warnings.some(({ code, text }) => code === "setup-file-unusual" && text.includes("deploy.json")));
  });

  it("composer.lock is read up to 2 MB, other files up to 256 KB; the server clock decides Laravel support", async () => {
    const lock = (/** @type {number} */ bytes) => JSON.stringify({ packages: [{ name: "laravel/framework", version: "v10.48.0" }, { name: "example/image", require: { "ext-imagick": "*" } }], pad: "a".repeat(bytes) });
    const files = { "composer.json": JSON.stringify({ require: { "laravel/framework": "^10.0" } }), "public/index.php": "<?php\n", "package.json": `{"x":"${"a".repeat(300 * 1024)}"}` };
    const codes = async () => (await inspectRepo(ctx, REPO)).warnings.map(({ code }) => code);
    repo().push({ ...files, "composer.lock": lock(400 * 1024) });
    assert.ok((await codes()).includes("php-extension"));
    assert.ok((await codes()).includes("laravel-eol"));
    const read = github.requests.filter(({ path: url }) => url.includes("/git/blobs/")).map(({ path: url }) => url.split("/").at(-1));
    const big = repo().flat(repo().commits.get(repo().refs.get("main") ?? "")?.tree ?? "").get("package.json")?.sha;
    assert.ok(!read.includes(big), "package.json over 256 KB is not read");
    fake.sys.now = () => new Date("2025-01-01T00:00:00Z");
    assert.ok(!(await codes()).includes("laravel-eol"));
    repo().push({ "composer.lock": lock(2 * 1024 * 1024) });
    assert.ok(!(await codes()).includes("php-extension"));
  });

  it("plain PHP: the files that index.php includes are read in a second round, and no others", async () => {
    repo().push({ "index.php": "<?php\ninclude 'koneksi.php';\n", "koneksi.php": "<?php\nmysql_connect('localhost');\n", "lain.php": "<?php\neach($a);\n" });
    const { warnings } = await inspectRepo(ctx, REPO);
    const old = warnings.find(({ code }) => code === "php-old-code")?.text ?? "";
    assert.match(old, /mysql_connect\(\) di koneksi\.php/);
    assert.doesNotMatch(old, /lain\.php/);
    const files = repo().flat(repo().commits.get(repo().refs.get("main") ?? "")?.tree ?? "");
    const read = (/** @type {string} */ path) => github.requests.filter(({ path: url }) => url.endsWith(`/git/blobs/${files.get(path)?.sha}`)).length;
    assert.deepEqual(["index.php", "koneksi.php", "lain.php"].map(read), [1, 1, 0]);
  });

  const blobsRead = () => github.requests.filter(({ path: url }) => url.includes("/git/blobs/")).map(({ path: url }) => url.split("/").at(-1));
  const next = (/** @type {string} */ folder) => ({ [`${folder}/package.json`]: JSON.stringify({ scripts: { build: "next build" }, dependencies: { next: "16" } }), [`${folder}/package-lock.json`]: "{}" });

  it("one app: the same answer as before, with three empty fields", async () => {
    const data = await inspectRepo(ctx, REPO);
    assert.deepEqual([data.apps, data.more, data.servedBy], [[], [], null]);
    const empty = await inspectRepo(ctx, 8);
    assert.deepEqual([empty.apps, empty.more, empty.servedBy], [[], [], null]);
  });

  it("frontend and backend in folders: both are proposed, named after the repository, and the root no longer warns", async () => {
    repo().push({
      "package.json": null, "src/index.js": null, ...next("apps/web"),
      "apps/api/composer.json": JSON.stringify({ require: { "slim/slim": "^4" } }), "apps/api/composer.lock": JSON.stringify({ packages: [{ name: "example/image", require: { "ext-imagick": "*" } }], pad: "a".repeat(400 * 1024) }),
      "apps/api/public/index.php": "<?php\ninclude 'x.php';\n", "my app/package.json": "{}",
    });
    const { data, error } = await call({ op: "github-inspect", repo: REPO });
    assert.equal(error, undefined);
    assert.deepEqual(data.apps.map((/** @type {any} */ app) => [app.directory, app.name, app.role, app.language, app.framework, app.paths, app.manifest.directory]), [
      ["apps/api", "words-api", "backend", "php", null, ["/api"], "apps/api"],
      ["apps/web", "words-web", "frontend", "node", "next", [], "apps/web"],
    ]);
    assert.ok(data.apps[0].warnings.some((/** @type {any} */ { code }) => code === "php-extension"), "composer.lock of a folder may be large too");
    assert.deepEqual([data.language, data.more, data.servedBy], ["other", [], null]);
    assert.deepEqual(data.warnings.map((/** @type {any} */ { code }) => code), ["folder-name"]);
    assert.match(data.warnings[0].text, /my app/);
  });

  it("a workspace is recognised from pnpm-workspace.yaml in the root", async () => {
    repo().push({ "package.json": "{}", "src/index.js": null, "pnpm-lock.yaml": "x", "pnpm-workspace.yaml": "packages:\n  - apps/*\n", ...next("apps/web"), "apps/web/package-lock.json": null });
    const { apps } = await inspectRepo(ctx, REPO);
    assert.deepEqual(apps.map(({ manifest }) => manifest.build), ["pnpm install --frozen-lockfile && pnpm --filter ./apps/web build && rm -rf apps/web/.next/cache"]);
  });

  it("at most 20 files of each folder and of six folders; the others are named", async () => {
    /** @type {Record<string, string>} */
    const files = {};
    for (let i = 0; i < 8; i += 1) for (const name of ["package.json", ...Array.from({ length: 30 }, (_, j) => `cmd/p${j}/main.go`), ...["next", "astro", "nuxt", "svelte", "vite"].flatMap((tool) => ["ts", "mts", "js", "mjs", "cjs"].map((ext) => `${tool}.config.${ext}`))]) files[`app${i}/${name}`] = `{"name":"${i}-${name}"}`;
    repo().push(files);
    const { more } = await inspectRepo(ctx, REPO);
    assert.deepEqual(more, ["app6", "app7"]);
    assert.ok(blobsRead().length > 100 && blobsRead().length <= 7 * 20, String(blobsRead().length));
  });

  it("a file that GitHub answers oddly only affects its own folder; an outage is reported", async () => {
    repo().push({ "package.json": null, "src/index.js": null, ...next("web"), "api/package.json": JSON.stringify({ scripts: { start: "node a.js" }, dependencies: { express: "5" } }) });
    const sha = repo().flat(repo().commits.get(repo().refs.get("main") ?? "")?.tree ?? "").get("api/package.json")?.sha ?? "";
    for (const reply of [() => answer(200, { encoding: "none", content: "" }), () => answer(404, { message: "Not Found" })]) {
      github.hook = ({ path: url }) => (url.endsWith(sha) ? reply() : undefined);
      const { apps } = await inspectRepo(ctx, REPO);
      assert.deepEqual(apps.map(({ directory, role }) => [directory, role]), [["api", "library"], ["web", "frontend"]]);
    }
    github.hook = ({ path: url }) => (url.endsWith(sha) ? answer(502, {}) : undefined);
    await assert.rejects(inspectRepo(ctx, REPO), /bermasalah/);
  });

  it("deployment files of apps that share the repository: content, problems, and whether the workflow is there", async () => {
    const own = (/** @type {string} */ name) => JSON.stringify({ ...MANIFEST, name });
    repo().push({
      ".shiplite/shop-web.json": own("shop-web"), ".github/workflows/deploy-shop-web.yml": "name: x\n", ".shiplite/shop-api.json": own("other"),
      ".shiplite/broken.json": "{", ".shiplite/list.json": "[]", ".shiplite/Bad.json": own("bad"), ".shiplite/sub/deep.json": own("deep"), ".shiplite/readme.md": "x",
    });
    const { data, error } = await call({ op: "github-inspect", repo: REPO });
    assert.equal(error, undefined);
    const byName = Object.fromEntries(data.files.map((/** @type {any} */ file) => [file.name, file]));
    assert.deepEqual(Object.keys(byName).sort(), ["broken", "list", "shop-api", "shop-web"]);
    assert.deepEqual(byName["shop-web"], { name: "shop-web", manifest: { ...MANIFEST, name: "shop-web" }, problems: [], workflow: true });
    assert.equal(byName["shop-api"].workflow, false);
    assert.match(byName["shop-api"].problems[0], /name: harus "shop-api"/);
    for (const name of ["broken", "list"]) {
      assert.equal(byName[name].manifest, null, name);
      assert.match(byName[name].problems.join(), new RegExp(`\\.shiplite/${name}\\.json`));
    }
  });

  it("at most 20 of those files are read, and none that is a link", async () => {
    /** @type {Record<string, any>} */
    const files = { ".shiplite/a-link.json": { ...repo().blob("/etc/shadow"), mode: "120000" } };
    for (let i = 10; i < 40; i += 1) files[`.shiplite/app-${i}.json`] = JSON.stringify({ ...MANIFEST, name: `app-${i}` });
    repo().push(files);
    const { files: found } = await inspectRepo(ctx, REPO);
    assert.equal(found.length, 20);
    assert.equal(found.find(({ name }) => name === "a-link")?.manifest ?? null, null);
    assert.ok(!blobsRead().includes(files[".shiplite/a-link.json"].sha));
    assert.deepEqual((await inspectRepo(ctx, 8)).files, []);
  });

  it("an id that is not a number, and a repository that is not allowed, are rejected", async () => {
    for (const id of [undefined, null, "7", 0, -1, 1.5, [7], { id: 7 }]) assert.equal((await call({ op: "github-inspect", repo: id })).ok, false, String(id));
    assert.match(String((await call({ op: "github-inspect", repo: 99 })).error), /belum diizinkan/);
  });
});

describe("several apps in one repository", () => {
  const WEB = nodeManifest("shop-web", { port: 4500, domains: ["shop.example.com"], directory: "web" });
  const API = nodeManifest("shop-api", { port: 4501, domains: ["shop.example.com"], paths: ["/api"], directory: "api" });
  const filesOf = (/** @type {string} */ name) => [`.github/workflows/deploy-${name}.yml`, `.shiplite/${name}.json`];
  const [WEB_KEY, API_KEY] = ["DEPLOY_SSH_KEY_SHOP_WEB", "DEPLOY_SSH_KEY_SHOP_API"];
  const setupApp = (/** @type {any} */ manifest, more = {}) => job({ type: "github-setup", target: manifest.name, args: { repo: REPO, manifest, separate: true, watch: [manifest.directory], ...more } });
  const registerBoth = () => {
    register("shop-web", 4500);
    register("shop-api", 4501);
  };
  const bound = (/** @type {string} */ name) => readAppOrigin(env.paths, name).repo;
  /** Merge the open pull request. */
  function merge() {
    const [pull] = repo().pulls.filter(({ state }) => state === "open");
    repo().refs.set("main", /** @type {string} */ (repo().refs.get(BRANCH)));
    Object.assign(pull, { state: "closed", merged_at: fake.sys.now().toISOString(), merge_commit_sha: repo().refs.get("main") });
  }

  it("each has its own files and key; the second one adds to the open pull request and takes nothing out of it", async () => {
    registerBoth();
    ok(await setupApp(WEB));
    const first = repo().secret(WEB_KEY);
    ok(await setupApp(API));
    const files = repo().files(BRANCH);
    assert.deepEqual(Object.keys(files).sort(), [...filesOf("shop-web"), ...filesOf("shop-api"), "package.json", "src/index.js"].sort());
    assert.deepEqual(JSON.parse(files[".shiplite/shop-web.json"] ?? ""), WEB);
    assert.match(files[".github/workflows/deploy-shop-api.yml"] ?? "", /- 'api\/\*\*'[^]*DEPLOY_SSH_KEY_SHOP_API/);
    assert.deepEqual(secretNames(), ["DEPLOY_HOST", "DEPLOY_HOST_KEY", API_KEY, WEB_KEY]);
    assert.equal(repo().secret(WEB_KEY), first, "the key of the other app is as it was");
    assert.deepEqual([bound("shop-web"), bound("shop-api")], Array(2).fill({ id: REPO, fullName: NAME, separate: true }));
    const [pull, ...others] = repo().pulls;
    assert.deepEqual(others, []);
    for (const file of [...filesOf("shop-web"), ...filesOf("shop-api"), "**shop-web**, **shop-api**"]) assert.ok(pull.body.includes(file), file);
    assert.match(pull.body, /semua aplikasi itu langsung di-deploy/);

    const commits = repo().commits.size;
    ok(await setupApp(WEB));
    assert.equal(repo().commits.size, commits, "nothing changed, so no commit");
    ok(await setupApp({ ...WEB, build: "npm run other" }));
    assert.deepEqual(JSON.parse(repo().files(BRANCH)[".shiplite/shop-api.json"] ?? ""), API);
  });

  it("the pull request is merged before the second app: a new one with only its files, although a workflow with paths is there", async () => {
    registerBoth();
    ok(await setupApp(WEB));
    merge();
    ok(await setupApp(API));
    assert.deepEqual(repo().pulls.map(({ state }) => state), ["closed", "open"]);
    assert.ok(!repo().pulls[1].body.includes("shop-web"));
    assert.deepEqual(Object.keys(repo().files(BRANCH)).sort(), [...filesOf("shop-web"), ...filesOf("shop-api"), "package.json", "src/index.js"].sort());
  });

  it("the pull request was closed: the files of the other app do not come back", async () => {
    registerBoth();
    ok(await setupApp(WEB));
    Object.assign(repo().pulls[0], { state: "closed" });
    ok(await setupApp(API));
    assert.deepEqual(Object.keys(repo().files(BRANCH)).sort(), [...filesOf("shop-api"), "package.json", "src/index.js"].sort());
  });

  it("deploy.json that the owner has for something else is not looked at", async () => {
    repo().push({ "deploy.json": "{ mine }\n", "src/index.js": "// code\n" });
    registerBoth();
    ok(await setupApp(WEB));
    assert.equal(repo().files(BRANCH)["deploy.json"], "{ mine }\n");
    assert.ok(!repo().pulls[0].body.includes("`deploy.json`"));
  });

  it("a workflow with paths that also starts elsewhere is refused before anything changes", async () => {
    registerBoth();
    ok(await setupApp(WEB));
    merge();
    const file = ".github/workflows/deploy-shop-web.yml";
    const text = repo().files("main")[file] ?? "";
    for (const changed of [text.replace("\njobs:", "  pull_request:\n\njobs:"), text.replace("    paths:", "    tags: ['*']\n    paths:")]) {
      assert.notEqual(changed, text);
      repo().push({ ...repo().files("main"), [file]: changed });
      refused(await setupApp(API), /tidak hanya berjalan saat push ke branch utama/);
      assert.deepEqual(allowed("shop-api"), []);
    }
  });

  it("one app with deploy.json and others beside it; a second one with deploy.json, and an app of another space, are refused", async () => {
    register();
    register("shop-api", 4501);
    ok(await setup());
    ok(await setupApp(API));
    assert.deepEqual(Object.keys(repo().files(BRANCH)).sort(), [WORKFLOW, "deploy.json", ...filesOf("shop-api"), "package.json", "src/index.js"].sort());
    assert.deepEqual(secretNames(), ["DEPLOY_HOST", "DEPLOY_HOST_KEY", "DEPLOY_SSH_KEY", API_KEY]);
    register("lain", 4502);
    refused(await job({ type: "github-setup", target: "lain", args: { repo: REPO, manifest: nodeManifest("lain", { port: 4502 }) } }), /sudah dipakai aplikasi "words"/);
    const { id } = await createSpace(ctx, { name: "Budi", limits: null });
    createAppAccount(ctx, "asing", { reservedPort: 4503, space: id });
    assert.throws(() => checkRepoFree(inSpace(ctx, id).paths, "asing", { id: REPO, fullName: NAME, separate: true }), { message: `repositori ${NAME} sudah dipakai di server ini` });
  });

  it("app-register: a second app is bound at once, because the secrets there are ours", async () => {
    const ask = (/** @type {string} */ name, /** @type {number} */ port, /** @type {any} */ repository) => call({ op: "app-register", name, port, key: false, origin: { repo: repository } });
    assert.equal((await ask("shop-web", 4500, { id: REPO, separate: true })).error, undefined);
    ok(await setupApp(WEB));
    assert.equal((await ask("shop-api", 4501, { id: REPO, separate: true })).error, undefined);
    assert.deepEqual(bound("shop-api"), { id: REPO, fullName: NAME, separate: true });
    assert.match((await ask("shop-two", 4502, { id: REPO, separate: "yes" })).error ?? "", /separate harus true atau false/);
    assert.deepEqual((await call({ op: "github-repos" })).data.map((/** @type {any} */ item) => item.apps), [["shop-api", "shop-web"], []]);
  });

  it("removal: only the key of that app goes while another one stays; the last one takes the rest", async () => {
    registerBoth();
    ok(await setupApp(WEB));
    writeAppOrigin(env.paths, "shop-api", { repo: { id: REPO, fullName: NAME, separate: true } }); // bound, but its setup was not run
    const remove = (/** @type {string} */ name) => job({ type: "app-remove", target: name, args: { purge: true, removeSecrets: true } });
    const { log } = await remove("shop-web");
    assert.match(log, /✓ Secret DEPLOY_SSH_KEY_SHOP_WEB di/);
    assert.deepEqual(secretNames(), ["DEPLOY_HOST", "DEPLOY_HOST_KEY"]);
    ok(await setupApp(API)); // what the removed app stored and committed is still known as ours
    ok(await remove("shop-api"));
    assert.deepEqual(secretNames(), []);
  });

  it("a new key for one app leaves that of the other", async () => {
    registerBoth();
    ok(await setupApp(WEB));
    ok(await setupApp(API));
    const [web, api, line] = [repo().secret(WEB_KEY), repo().secret(API_KEY), allowed("shop-web")];
    assert.equal((await call({ op: "app-rotate-key", name: "shop-api" })).error, undefined);
    assert.equal(repo().secret(WEB_KEY), web);
    assert.notEqual(repo().secret(API_KEY), api);
    assert.deepEqual(allowed("shop-web"), line);
  });

  it("progress: each app has the runs of its own workflow, and before its setup not the pull request of the other", async () => {
    registerBoth();
    ok(await setupApp(WEB));
    writeAppOrigin(env.paths, "shop-api", { repo: { id: REPO, fullName: NAME, separate: true } });
    assert.equal((await repoProgress(ctx, "shop-web")).pull?.state, "open");
    assert.deepEqual(await repoProgress(ctx, "shop-api"), { pull: null, run: null });
    ok(await setupApp(API));
    merge();
    github.requests.length = 0;
    for (const name of ["shop-web", "shop-api"]) assert.equal((await repoProgress(ctx, name)).pull?.state, "merged");
    assert.deepEqual(github.requests.map(({ path: url }) => /workflows\/(.*)\/runs/.exec(url)?.[1]).filter(Boolean), ["deploy-shop-web.yml", "deploy-shop-api.yml"]);
  });

  it("two setups at the same time wait for each other", async () => {
    registerBoth();
    const sleep = (/** @type {number} */ ms) => new Promise((done) => setTimeout(done, ms / 100));
    ctx = { ...ctx, sys: { ...ctx.sys, sleep } };
    for (const result of await Promise.all([setupApp(WEB), setupApp(API)])) ok(result);
    assert.equal(repo().pulls.length, 1);
    for (const file of [...filesOf("shop-web"), ...filesOf("shop-api")]) assert.ok(repo().files(BRANCH)[file], file);
  });

  it("github-link --separate, and register --rotate-key names the secret of the app", async () => {
    registerBoth();
    assert.equal(await main(["github-link", "shop-web", NAME, "--separate"], ctx), 0);
    assert.deepEqual(bound("shop-web"), { id: REPO, fullName: NAME, separate: true });
    assert.equal(await main(["github-link", "shop-web", NAME], ctx), 0);
    assert.equal(bound("shop-web")?.separate, true, "it stays as it is bound");
    await main(["register", "shop-web", "--rotate-key"], ctx);
    assert.match(fake.logs.at(-1) ?? "", /^DEPLOY_SSH_KEY_SHOP_WEB = /m);
  });
});

describe("repoProgress", () => {
  const at = (/** @type {number} */ minutes) => new Date(Date.parse("2026-11-24T12:00:00Z") + minutes * 60_000).toISOString();
  let nextRun = 1;
  /** @param {Record<string, unknown>} over */
  function addRun(over) {
    const id = nextRun++;
    repo().runs.push({
      id, html_url: `https://github.com/${NAME}/actions/runs/${id}`, status: "completed", conclusion: "success", event: "push", head_branch: "main",
      head_sha: repo().refs.get("main"), head_repository: { id: REPO }, run_started_at: at(1), ...over,
    });
    return id;
  }
  const progress = async () => {
    const { data, error } = await call({ op: "github-runs", name: "words" });
    assert.equal(error, undefined);
    return data;
  };

  it("not merged, queued, running, failed with the step name, succeeded", async () => {
    register();
    assert.deepEqual(await progress(), { pull: null, run: null });
    ok(await setup());
    const url = `https://github.com/${NAME}/pull/1`;
    assert.deepEqual(await progress(), { pull: { url, state: "open", mergedAt: null }, run: null });
    const commit = repo().merge(repo().pulls[0], at(0));
    const pull = { url, state: "merged", mergedAt: at(0) };
    assert.deepEqual(await progress(), { pull, run: null });
    const id = addRun({ status: "queued", conclusion: null });
    const run = { url: `https://github.com/${NAME}/actions/runs/${id}`, step: null, commit, cancelled: false };
    assert.deepEqual(await progress(), { pull, run: { ...run, status: "queued" } });
    repo().runs[0].status = "in_progress";
    assert.deepEqual((await progress()).run, { ...run, status: "running" });
    Object.assign(repo().runs[0], { status: "completed", conclusion: "failure" });
    repo().jobs[id] = [
      { name: "ok", conclusion: "success", steps: [] },
      { name: "deploy / deploy", conclusion: "failure", steps: [{ name: "Siapkan", conclusion: "success" }, { name: "Build\u202e\naplikasi", conclusion: "failure" }, { name: "Kirim", conclusion: "skipped" }] },
    ];
    assert.deepEqual((await progress()).run, { ...run, status: "failed", step: "Build aplikasi" });
    // A fix pushed afterwards: the latest run is shown.
    addRun({ run_started_at: at(9) });
    assert.equal((await progress()).run.status, "ok");
    assert.ok(github.requests.every(({ path: url }) => !url.endsWith("/logs")));
  });

  it("a cancelled run is told apart from one that failed without a failed step", async () => {
    register();
    ok(await setup());
    repo().merge(repo().pulls[0], at(0));
    const id = addRun({ conclusion: "cancelled" });
    repo().jobs[id] = [{ name: "deploy / deploy", conclusion: "cancelled", steps: [{ name: "Build", conclusion: "cancelled" }] }];
    const result = async () => {
      const { status, step, cancelled } = (await progress()).run;
      return { status, step, cancelled };
    };
    assert.deepEqual(await result(), { status: "failed", step: null, cancelled: true });
    repo().runs[0].conclusion = "startup_failure";
    repo().jobs[id] = [];
    assert.deepEqual(await result(), { status: "failed", step: null, cancelled: false });
  });

  it("runs from before the merge, from a fork's pull request, or from before the secrets were stored do not count", async () => {
    register();
    repo().push({ "deploy.json": TEXT, [WORKFLOW]: callerWorkflow("main") });
    const before = addRun({ conclusion: "failure", run_started_at: "2026-11-24T09:00:00Z" });
    ok(await setup());
    assert.deepEqual(await progress(), { pull: null, run: null });
    addRun({ event: "pull_request" });
    addRun({ head_repository: { id: 999 } });
    assert.equal((await progress()).run, null);
    // Re-run after the secrets were stored: same run, new start time.
    Object.assign(repo().runs.find((run) => run.id === before), { run_started_at: at(5), conclusion: "success" });
    assert.equal((await progress()).run.status, "ok");
  });

  it("results of an earlier registration are not shown as results of this one", async () => {
    register();
    ok(await setup());
    repo().merge(repo().pulls[0], at(0));
    addRun({});
    assert.equal((await progress()).run.status, "ok");
    ok(await job({ type: "app-remove", target: "words", args: { purge: true, removeSecrets: true } }));
    // Both clocks move past the earlier run.
    const later = (/** @type {number} */ minutes) => () => new Date(at(minutes));
    fake.sys.now = later(30);
    github.clock = later(30);
    for (const token of github.tokens.keys()) github.tokens.delete(token);
    const { ok: done, error } = await call({ op: "app-register", name: "words", port: 4500, key: false, origin: { repo: { id: REPO } } });
    assert.equal(done, true, error);
    assert.deepEqual(await progress(), { pull: null, run: null });
    ok(await setup());
    assert.deepEqual(await progress(), { pull: null, run: null });
    addRun({ run_started_at: at(31) });
    assert.equal((await progress()).run.status, "ok");
  });

  it("the run of this very merge is never missed: whole seconds, server clock fast or slow, run started before the merge time", async () => {
    register();
    for (const skew of [-90, 0, 90]) {
      github.repos.delete(REPO);
      repo().push({ "index.html": "x" });
      writeAppOrigin(env.paths, "words", { repo: null });
      // Server and GitHub within the same second, but for the skew.
      const base = Date.parse(at(60)) + 900;
      github.clock = () => new Date(base);
      fake.sys.now = () => new Date(base + skew * 1000);
      ok(await setup());
      const second = at(60).replace(".000Z", "Z");
      const commit = repo().merge(repo().pulls[0], second);
      addRun({ run_started_at: new Date(Date.parse(at(60)) - 2000).toISOString() });
      const { pull, run } = await progress();
      assert.equal(pull?.state, "merged", `skew ${skew}`);
      assert.deepEqual([run?.status, run?.commit], ["ok", commit], `skew ${skew}`);
    }
  });

  it("a linked app that was never set up: only runs since its registration", async () => {
    register();
    repo().push({ "deploy.json": TEXT, [WORKFLOW]: callerWorkflow("main") });
    writeAppOrigin(env.paths, "words", { repo: { id: REPO, fullName: NAME } });
    addRun({ run_started_at: "2026-11-01T00:00:00Z" });
    assert.equal((await progress()).run, null);
    addRun({ run_started_at: at(5) });
    assert.equal((await progress()).run.status, "ok");
  });

  it("runs of a deploy.yml that does not use Shiplite are not deployments", async () => {
    register();
    repo().push({ [WORKFLOW]: "name: x\n" });
    ok(await setup());
    repo().merge(repo().pulls[0], at(0));
    addRun({});
    assert.equal((await progress()).run, null);
    repo().push({ [WORKFLOW]: callerWorkflow("main") });
    addRun({ run_started_at: at(5) });
    assert.equal((await progress()).run.status, "ok");
  });

  it("closed without merging; links outside https://github.com are rejected", async () => {
    register();
    ok(await setup());
    repo().pulls[0].state = "closed";
    assert.deepEqual(await repoProgress(ctx, "words"), { pull: { url: `https://github.com/${NAME}/pull/1`, state: "closed", mergedAt: null }, run: null });
    for (const url of ["https://github.com.example.com/x", "javascript:alert(1)", "http://github.com/x", null]) {
      repo().pulls[0].html_url = url;
      await assert.rejects(repoProgress(ctx, "words"), /jawaban GitHub tidak dikenal/);
    }
  });
});
