// @ts-check
// Builds on GitHub (lib/build-watch.js): the last run of every linked app, and its failures, against a fake GitHub.
import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { inspect } from "node:util";
import { callerWorkflow } from "../lib/app-admin.js";
import { watchBuild, watchBuilds } from "../lib/build-watch.js";
import { openFailure, readFailures, recordFailure, updateFailures } from "../lib/failures.js";
import { finishGithub, startGithub } from "../lib/github-admin.js";
import { appPaths, createAppAccount, readState, writeAppOrigin, writeMove, writeState } from "../lib/registry.js";
import { appWorkflow } from "../lib/repo-files.js";
import { createSpace, inSpace, updateSpace } from "../lib/spaces.js";
import { answer, fakeGithub, fakeInstallation, fakeRepo, SIGNATURE } from "./fixtures/github.js";
import { createTestEnv, fakeSystem, holdLock } from "./helpers.js";

const MINUTE = 60_000;
const START = Date.parse("2026-12-25T10:00:00.000Z");
const WORKFLOW = ".github/workflows/deploy.yml";
/** ISO, minutes after START. @param {number} minutes */
const at = (minutes) => new Date(START + minutes * MINUTE).toISOString();
/** As GitHub writes it: whole seconds. @param {number} minutes */
const githubTime = (minutes) => at(minutes).replace(".000Z", "Z");

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {ReturnType<typeof fakeGithub>} */
let github;
/** @type {ReturnType<typeof fakeSystem>} */
let fake;
/** @type {any} */
let ctx;
let clock = START;
let nextRun = 100;

beforeEach(() => {
  env = createTestEnv();
  clock = START;
  nextRun = 100;
  const now = () => new Date(clock);
  fake = fakeSystem();
  github = fakeGithub({ now });
  ctx = { paths: env.paths, sys: { ...fake.sys, now }, fetch: github.fetch };
});
afterEach(() => env.cleanup());

/** @param {any} [where] */
async function connect(where = ctx) {
  const { state } = await startGithub(where, { owner: null, returnUrl: "https://panel.example.com/github/callback" });
  await finishGithub(where, { code: github.newCode(), state });
}

/** An app that is linked to a repository with the workflow of Shiplite. @param {string} name @param {number} repo @param {string} [space] */
function addApp(name, repo, space) {
  createAppAccount(ctx, name, space === undefined ? {} : { space });
  writeAppOrigin(env.paths, name, { repo: { id: repo, fullName: `contoh/${name}` } });
  allow(repo, name);
}

/** @param {number} repo @param {string} name */
function allow(repo, name) {
  const [installation] = github.installations;
  if (installation === undefined) github.installations = [fakeInstallation([fakeRepo(repo, `contoh/${name}`)])];
  else installation.repos.push(fakeRepo(repo, `contoh/${name}`));
  github.contents(repo).push({ [WORKFLOW]: callerWorkflow("main") });
}

/** The usual start: one app, connected, and the first requests forgotten. */
async function one() {
  await connect();
  addApp("toko", 7);
  clock += MINUTE;
  github.requests.length = 0;
}

/** @param {number} minutes start @param {Record<string, unknown>} [over] */
function addRun(minutes, over = {}, repo = 7) {
  const id = nextRun++;
  const contents = github.contents(repo);
  const run = {
    id, run_attempt: 1, html_url: `https://github.com/contoh/toko/actions/runs/${id}`, status: "completed", conclusion: "success", event: "push",
    head_branch: "main", head_sha: contents.refs.get("main"), head_commit: { message: `Perubahan ${id}\n\nisi` }, head_repository: { id: repo },
    run_started_at: githubTime(minutes), updated_at: githubTime(minutes + 2), ...over,
  };
  contents.runs.push(run);
  return run;
}

/** A run that failed in a step, with its log. @param {number} minutes @param {Record<string, unknown>} [over] */
function addFailed(minutes, over = {}, log = "npm error code E404\nProcess completed with exit code 1.\n", repo = 7) {
  const run = addRun(minutes, { conclusion: "failure", ...over }, repo);
  giveJob(run.id, log, repo);
  return run;
}

/** @param {number} run @param {string | null} log */
function giveJob(run, log, repo = 7) {
  const contents = github.contents(repo);
  contents.jobs[run] = [{ id: run * 10, name: "deploy / deploy", conclusion: "failure", steps: [{ name: "Siapkan", conclusion: "success" }, { name: "Pasang paket", conclusion: "failure" }] }];
  if (log !== null) contents.logs.set(run * 10, Buffer.from(log));
}

const stored = (name = "toko") => readFailures(env.paths, name);
const file = (name = "toko") => appPaths(env.paths, name).failures;
/** @param {any} run @param {string} status */
const build = (run, status) => ({
  id: run.id, attempt: run.run_attempt, status, sha: run.head_sha, title: `Perubahan ${run.id}`, url: run.html_url, startedAt: new Date(run.run_started_at).toISOString(),
});
const paths = () => github.requests.map((r) => r.path);
/** One round, a minute later. */
const look = async () => {
  clock += MINUTE;
  github.requests.length = 0;
  github.downloads.length = 0;
  return watchBuilds(ctx);
};
const FINE = [{ space: "main", problem: null }];

/** What deploy() records on this server. @param {string} sha @param {number} minutes @param {string} [error] */
const serverRecords = (sha, minutes, error = "app@toko crash saat start") =>
  recordFailure(ctx, "toko", { source: "server", sha, title: "judul", branch: null, run: null, step: null, at: at(minutes), text: `${error}\n`, facts: { error } });
/** @param {number} minutes @param {"ok" | "failed" | "rollback"} result */
function addHistory(minutes, result, name = "toko", sha = "a".repeat(40)) {
  const app = appPaths(env.paths, name);
  const state = readState(app, name);
  writeState(app, { ...state, history: [...state.history, { release: `r${minutes}`, sha, at: at(minutes), result }] });
}

describe("the last build", () => {
  it("apps that share a repository: each has the builds of its own workflow", async () => {
    await connect();
    const repo = { id: 7, fullName: "contoh/shop", separate: true };
    allow(7, "shop");
    for (const name of ["shop-web", "shop-api"]) {
      createAppAccount(ctx, name);
      writeAppOrigin(env.paths, name, { repo });
    }
    const workflowOf = (/** @type {string} */ name) => `.github/workflows/deploy-${name}.yml`;
    github.contents(7).push(Object.fromEntries(["shop-web", "shop-api"].map((name) => [workflowOf(name), appWorkflow("main", name, ["src"])])));
    const good = addRun(1, { path: workflowOf("shop-web") });
    const bad = addFailed(2, { path: workflowOf("shop-api") });
    assert.deepEqual(await look(), FINE);
    assert.deepEqual([stored("shop-web").build?.id, stored("shop-web").entries.length], [good.id, 0]);
    assert.deepEqual([stored("shop-api").build?.id, stored("shop-api").entries.map(({ run }) => run?.id)], [bad.id, [bad.id]]);
  });

  it("two requests per space and one per app; the workflow is only read for a run that is new", async () => {
    await connect();
    for (const [name, repo] of /** @type {[string, number][]} */ ([["toko", 7], ["blog", 8], ["kantor", 9]])) {
      addApp(name, repo);
      addRun(1, {}, repo);
    }
    createAppAccount(ctx, "tanpa-repo");
    clock = START + 5 * MINUTE;
    assert.deepEqual(await look(), FINE);
    assert.equal(github.requests.length, 2 + 3 + 3);
    assert.deepEqual(github.requests.find((r) => r.path === "/repositories/7/actions/workflows/deploy.yml/runs")?.query, { per_page: "5" });
    assert.deepEqual(github.requests.find((r) => r.path.endsWith("/access_tokens"))?.body, { permissions: { actions: "read", contents: "read", metadata: "read" } });
    assert.deepEqual(await look(), FINE);
    assert.deepEqual(paths().sort(), [
      "/app/installations", "/app/installations/501/access_tokens",
      ...[7, 8, 9].map((repo) => `/repositories/${repo}/actions/workflows/deploy.yml/runs`),
    ]);
    assert.ok(!fs.existsSync(file("tanpa-repo")));
  });

  it("queued, running, succeeded: each is stored, and nothing is written when nothing changed", async (t) => {
    await one();
    const run = addRun(1, { status: "queued", conclusion: null });
    await look();
    assert.deepEqual(stored(), { build: build(run, "queued"), entries: [] });
    run.status = "in_progress";
    await look();
    assert.deepEqual(stored().build, build(run, "running"));
    assert.equal(github.requests.length, 3, "the workflow of a known run is not read again");
    const inode = fs.statSync(file()).ino;
    const writes = t.mock.method(fs, "writeFileSync");
    await look();
    assert.equal(writes.mock.callCount(), 0, "not even the lock");
    writes.mock.restore();
    assert.equal(fs.statSync(file()).ino, inode);
    Object.assign(run, { status: "completed", conclusion: "success" });
    await look();
    assert.deepEqual(stored(), { build: build(run, "ok"), entries: [] });
  });

  it("pull requests, forks, and a deploy.yml that is not Shiplite's are no builds of the app", async () => {
    await one();
    addFailed(1, { event: "pull_request" });
    addFailed(2, { head_repository: { id: 999 } });
    addFailed(3, { head_repository: null });
    assert.deepEqual(await look(), FINE);
    assert.ok(!fs.existsSync(file()));
    const own = addRun(4);
    await look();
    assert.deepEqual(stored().build, build(own, "ok"));
    github.contents(7).push({ [WORKFLOW]: "name: lain\n" });
    addFailed(5);
    assert.deepEqual(await look(), FINE);
    assert.deepEqual(stored(), { build: build(own, "ok"), entries: [] });
  });

  it("no workflow yet, or a repository that is no longer allowed: nothing to see, and no problem", async () => {
    await one();
    github.contents(7).push({ [WORKFLOW]: null });
    assert.deepEqual(await look(), FINE);
    github.installations[0]?.repos.splice(0);
    assert.deepEqual(await look(), FINE);
    assert.ok(!fs.existsSync(file()));
  });

  it("a run from before the registration belongs to an earlier app", async () => {
    await one();
    addFailed(-30);
    await look();
    assert.ok(!fs.existsSync(file()));
  });

  it("a build that was deleted on GitHub while it ran does not run forever", async () => {
    await one();
    const old = addRun(1);
    const run = addRun(2, { status: "in_progress", conclusion: null });
    await look();
    github.contents(7).runs = [old];
    await look();
    assert.deepEqual(stored(), { build: build(run, "cancelled"), entries: [] });

    // It was the only one, so the list is empty now.
    const only = addRun(3, { status: "queued", conclusion: null });
    await look();
    github.contents(7).runs = [];
    await look();
    assert.deepEqual(stored().build, build(only, "cancelled"));
  });

  it("deleted while GitHub still lists five older ones", async () => {
    await one();
    for (let minutes = 1; minutes <= 6; minutes += 1) addRun(minutes);
    const run = addRun(8, { status: "in_progress", conclusion: null });
    await look();
    github.contents(7).runs.pop();
    await look();
    assert.deepEqual(stored().build, build(run, "cancelled"));
  });

  it("a build that cannot be found or asked for is given up after two hours, not before", async () => {
    /** Hide the run, and show it again. @type {[string, () => unknown, () => unknown][]} */
    const cases = [
      ["the repository is not allowed", () => { const [installation] = github.installations; const repos = installation?.repos.splice(0) ?? []; return () => installation?.repos.push(...repos); }, () => {}],
      ["GitHub is down", () => { github.hook = () => { throw new TypeError("fetch failed"); }; }, () => { github.hook = () => undefined; }],
      ["pushed out by pull requests", () => { for (let i = 0; i < 5; i += 1) addRun(10, { event: "pull_request" }); }, () => { const { runs } = github.contents(7); runs.splice(1); }],
      ["not linked any more", () => writeAppOrigin(env.paths, "toko", { repo: null }), () => writeAppOrigin(env.paths, "toko", { repo: { id: 7, fullName: "contoh/toko" } })],
    ];
    await one();
    for (const [label, hide, show] of cases) {
      fs.rmSync(file(), { force: true });
      clock = START + 2 * MINUTE;
      github.contents(7).runs = [];
      const run = addFailed(2, { status: "in_progress", conclusion: null });
      await look();
      assert.equal(stored().build?.status, "running", label);
      const undo = hide();
      clock = START + 121 * MINUTE;
      await look(); // exactly two hours
      assert.equal(stored().build?.status, "running", label);
      await look();
      assert.deepEqual(stored(), { build: build(run, "cancelled"), entries: [] }, label);
      // Seen again after all: what became of it still counts.
      if (typeof undo === "function") undo();
      show();
      Object.assign(run, { status: "completed", conclusion: "failure", updated_at: githubTime(124) });
      clock = START + 130 * MINUTE;
      await look();
      assert.deepEqual([stored().build?.status, stored().entries.length], ["failed", 1], label);
    }
  });

  it("GitHub disconnected: the space is skipped, and its old build is given up as well", async () => {
    await one();
    addRun(1, { status: "in_progress", conclusion: null });
    await look();
    fs.rmSync(env.paths.githubConfig);
    clock = START + 122 * MINUTE;
    assert.deepEqual(await look(), []);
    assert.deepEqual(github.requests, []);
    assert.equal(stored().build?.status, "cancelled");
  });

  it("a build that GitHub still lists as waiting is not given up", async () => {
    await one();
    const run = addRun(1, { status: "queued", conclusion: null });
    await look();
    clock = START + 300 * MINUTE;
    await look();
    assert.deepEqual(stored().build, build(run, "queued"));
  });

  it("titles and branches are one line of ordinary text; a strange answer is a problem and stores nothing", async () => {
    await one();
    const run = addRun(1, { head_commit: { message: `\u202eAwal\u0007 ${"x".repeat(500)}\nisi` } });
    await look();
    assert.match(stored().build?.title ?? "", /^Awal x{50,}$/);
    assert.ok((stored().build?.title ?? "").length <= 200);
    const saved = fs.readFileSync(file(), "utf8");
    for (const change of [{ id: "1" }, { head_sha: "../x" }, { html_url: "https://example.com/x" }, { html_url: "javascript:alert(1)" }, { run_started_at: "kemarin" }, { run_attempt: 0 }]) {
      github.contents(7).runs = [run, { ...run, id: 999, run_started_at: githubTime(3), ...change }];
      const [result] = await look();
      assert.match(result?.problem ?? "", /^toko: jawaban GitHub tidak dikenal/, JSON.stringify(change));
    }
    assert.equal(fs.readFileSync(file(), "utf8"), saved);
  });
});

describe("failures", () => {
  it("a failed build is recorded once, with its step, run, and the cause from the log", async () => {
    await one();
    addRun(1);
    await look();
    const run = addFailed(5, {}, "2026-12-25T10:06:00.0000000Z baris\n2026-12-25T10:06:01.0000000Z ##[error]penanda-log\n");
    await look();
    const { build: last, entries } = stored();
    assert.deepEqual(last, build(run, "failed"));
    assert.equal(entries.length, 1);
    const { id: _id, rule: _rule, values: _values, evidence, ...rest } = /** @type {any} */ (entries[0]);
    assert.deepEqual(rest, {
      at: at(3), source: "github", sha: run.head_sha, title: `Perubahan ${run.id}`, branch: "main", run: { id: run.id, attempt: 1, url: run.html_url }, step: "Pasang paket", count: 1,
    }, "no later than now on the clock of this server");
    assert.match(evidence.join("\n"), /penanda-log/);
    assert.deepEqual(github.downloads.map((d) => d.method), ["HEAD", "GET"]);
    const saved = fs.readFileSync(file(), "utf8");
    await look();
    assert.equal(fs.readFileSync(file(), "utf8"), saved);
    assert.equal(github.requests.length, 3);
    assert.ok(!saved.includes(SIGNATURE) && ![...fake.calls, ...fake.logs].join("\n").includes(SIGNATURE));
  });

  it("a branch name that is not clean, empty, or too long is left out", async () => {
    await one();
    addRun(1);
    await look();
    clock = START + 60 * MINUTE;
    const names = ["fitur/baru", "a\u202eb", "", "a".repeat(256), 5];
    names.forEach((head_branch, i) => addFailed(5 + i, { head_branch }, `##[error]${"abcde"[i]}\n`));
    await look();
    assert.deepEqual(stored().entries.map((entry) => entry.branch), ["fitur/baru", null, null, null, null]);
  });

  it("without a log, or without a failed job, the failure is recorded with what is known", async () => {
    await one();
    addRun(1);
    await look();
    clock = START + 20 * MINUTE;
    const first = addRun(5, { conclusion: "failure" });
    giveJob(first.id, null);
    await look();
    assert.deepEqual(stored().entries.map(({ step, rule, evidence }) => ({ step, rule, evidence })), [{ step: "Pasang paket", rule: null, evidence: [] }]);
    addRun(8, { conclusion: "startup_failure" });
    await look();
    assert.deepEqual(stored().entries.map((entry) => entry.step).sort(), ["Pasang paket", null].sort());
    assert.deepEqual(github.downloads, []);
  });

  it("the server recorded this commit after the run started: its record only gets the run, and the log stays closed", async () => {
    await one();
    addRun(1);
    await look();
    clock = START + 20 * MINUTE;
    const run = addFailed(10);
    await serverRecords(String(run.head_sha), 11);
    const [before] = stored().entries;
    await look();
    assert.deepEqual(stored(), { build: build(run, "failed"), entries: [{ ...before, run: { id: run.id, attempt: 1, url: run.html_url } }] });
    assert.deepEqual(github.downloads, []);
    assert.ok(!paths().some((path) => path.endsWith("/jobs")));
  });

  it("a record of the server from before the run, of another commit, or with another run is not that of this run", async () => {
    await one();
    addRun(1);
    await look();
    clock = START + 30 * MINUTE;
    const sha = github.contents(7).refs.get("main") ?? "";
    await serverRecords(sha, 9, "sebelum");
    await serverRecords("b".repeat(40), 11, "commit lain");
    await serverRecords(sha, 12, "milik run lain");
    const other = { id: 5, attempt: 1, url: "https://github.com/contoh/toko/actions/runs/5" };
    await updateFailures(ctx, "toko", ({ build: last, entries }) => ({ build: last, entries: entries.map((entry) => (entry.at === at(12) ? { ...entry, run: other } : entry)) }));
    const run = addFailed(10);
    await look();
    const { entries } = stored();
    assert.deepEqual(entries.filter((entry) => entry.source === "server").map((entry) => entry.run?.id ?? null), [null, null, 5]);
    assert.deepEqual(entries.filter((entry) => entry.source === "github").map((entry) => entry.run?.id), [run.id]);
  });

  it("a second attempt that fails again is a new occurrence", async () => {
    await one();
    addRun(1);
    await look();
    clock = START + 10 * MINUTE;
    const log = "##[error]penyebab yang sama\n";
    const run = addFailed(5, {}, log);
    await look();
    Object.assign(run, { run_attempt: 2, run_started_at: githubTime(20), updated_at: githubTime(22), status: "in_progress", conclusion: null });
    clock = START + 21 * MINUTE;
    await look();
    assert.deepEqual([stored().build?.status, stored().build?.attempt, stored().entries.length], ["running", 2, 1]);
    Object.assign(run, { status: "completed", conclusion: "failure" });
    await look();
    const { entries, build: last } = stored();
    assert.deepEqual([last?.status, entries.length, entries[0]?.count, entries[0]?.run?.attempt, entries[0]?.at], ["failed", 1, 2, 2, at(22)]);
    // The server refuses the third one, with a cause of its own.
    Object.assign(run, { run_attempt: 3, run_started_at: githubTime(30), updated_at: githubTime(32) });
    clock = START + 33 * MINUTE;
    await serverRecords(String(run.head_sha), 31);
    await look();
    assert.deepEqual(stored().entries.map((entry) => [entry.source, entry.run?.attempt]), [["github", 2], ["server", 3]]);
  });

  it("cancelled, skipped, and stale runs are no failures", async () => {
    await one();
    addRun(1);
    await look();
    for (const [minutes, conclusion] of /** @type {[number, string][]} */ ([[2, "cancelled"], [3, "skipped"], [4, "neutral"], [5, "stale"], [6, "action_required"]])) {
      const run = addRun(minutes, { conclusion });
      await look();
      assert.deepEqual(stored(), { build: build(run, "cancelled"), entries: [] }, conclusion);
    }
    addRun(7, { conclusion: "timed_out" });
    await look();
    assert.deepEqual([stored().build?.status, stored().entries.length], ["failed", 1]);
  });

  it("one build runs and the next one waits: neither failure is missed, and each is recorded once", async () => {
    await one();
    addRun(1);
    await look();
    const first = addFailed(5, { status: "in_progress", conclusion: null }, "##[error]pertama\n");
    const second = addFailed(6, { status: "queued", conclusion: null }, "##[error]kedua\n");
    await look();
    assert.deepEqual(stored().build, build(first, "running"));
    clock = START + 10 * MINUTE;
    Object.assign(first, { status: "completed", conclusion: "failure", updated_at: githubTime(8) });
    second.status = "in_progress";
    await look();
    assert.deepEqual([stored().build?.id, stored().build?.status], [second.id, "running"]);
    Object.assign(second, { status: "completed", conclusion: "failure", updated_at: githubTime(9) });
    await look();
    await look();
    assert.deepEqual(stored().entries.map((entry) => entry.run?.id), [first.id, second.id]);
    assert.deepEqual(stored().build, build(second, "failed"));
  });

  it("several builds since the last look, two of them in the same second: every failure is recorded", async () => {
    await one();
    addRun(1);
    await look();
    clock = START + 20 * MINUTE;
    const failed = [addFailed(5, {}, "##[error]a\n"), addFailed(5, {}, "##[error]b\n")];
    const last = addRun(7);
    await look();
    assert.deepEqual(stored().entries.map((entry) => entry.run?.id), failed.map((run) => run.id));
    assert.deepEqual(stored().build, build(last, "ok"));
  });

  it("the first look: only the last run, and no failure when a version worked after it", async () => {
    await one();
    clock = START + 60 * MINUTE;
    addFailed(4.9);
    const last = addFailed(5);
    addHistory(6, "ok"); // of an earlier build that ended while this one waited
    await look();
    assert.deepEqual(stored().entries.map((entry) => [entry.run?.id, entry.count]), [[last.id, 1]]);
    assert.ok(openFailure(env.paths, "toko"));

    for (const [name, repo, result] of /** @type {[string, number, "ok" | "rollback" | "failed"][]} */ ([["blog", 8, "ok"], ["kantor", 9, "rollback"], ["galeri", 10, "failed"]])) {
      clock = START;
      addApp(name, repo);
      clock = START + 60 * MINUTE;
      const run = addFailed(5, {}, undefined, repo);
      addHistory(8, result, name);
      await look();
      assert.equal(stored(name).build?.id, run.id);
      assert.equal(stored(name).entries.length, result === "failed" ? 1 : 0, name);
    }
  });

  it("two versions refused for the same reason between two looks: one record with two occurrences", async () => {
    await one();
    addRun(1);
    await look();
    clock = START + 20 * MINUTE;
    const failed = [addFailed(5), addFailed(8, { head_sha: "b".repeat(40) })];
    github.contents(7).commits.set("b".repeat(40), /** @type {any} */ (github.contents(7).commits.get(String(failed[0]?.head_sha))));
    for (const run of failed) {
      const minutes = (Date.parse(String(run.run_started_at)) - START) / MINUTE + 1;
      addHistory(minutes, "failed", "toko", String(run.head_sha));
      await serverRecords(String(run.head_sha), minutes);
    }
    assert.deepEqual(stored().entries.map((entry) => entry.count), [2]);
    await look();
    const [, last] = failed;
    assert.deepEqual(stored().entries.map(({ source, count, run }) => [source, count, run?.id]), [["server", 2, last?.id]]);
    assert.equal(stored().build?.id, last?.id);
    assert.deepEqual(github.downloads, []);
  });

  it("a version that became active is no open failure, though its run failed afterwards; an older or other one says nothing", async () => {
    await one();
    addRun(1);
    await look();
    clock = START + 20 * MINUTE;
    const run = addFailed(5);
    addHistory(6, "ok", "toko", String(run.head_sha));
    await look();
    assert.deepEqual(stored(), { build: build(run, "failed"), entries: [] });
    clock = START + 40 * MINUTE;
    const next = addFailed(30);
    addHistory(29, "ok", "toko", String(next.head_sha));
    addHistory(29.5, "failed", "toko", String(next.head_sha));
    addHistory(31, "failed", "toko", "c".repeat(40));
    await look();
    assert.deepEqual(stored().entries.map((entry) => entry.run?.id), [next.id]);
  });

  it("the process ends between the record and the build: the next round finishes it, and counts once", async (t) => {
    await one();
    addRun(1);
    await look();
    const before = stored().build;
    const run = addFailed(5);
    const { renameSync } = fs;
    let writes = 0;
    const rename = t.mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
      if (to === file() && ++writes === 2) throw new Error("mati");
      renameSync(from, to);
    });
    await look();
    rename.mock.restore();
    assert.deepEqual(stored().build, before);
    assert.deepEqual(stored().entries.map((entry) => entry.count), [1]);
    await look();
    assert.deepEqual(github.downloads, [], "its log is not needed again");
    assert.deepEqual(stored().build, build(run, "failed"));
    assert.deepEqual(stored().entries.map((entry) => entry.count), [1]);
  });

  it("a record that cannot be written is a problem, and the build waits for it", async (t) => {
    await one();
    addRun(1);
    await look();
    const before = stored().build;
    addFailed(5);
    const { renameSync } = fs;
    const rename = t.mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
      if (to === file()) throw new Error("disk penuh");
      renameSync(from, to);
    });
    assert.match((await look())[0]?.problem ?? "", /belum dapat dicatat/);
    rename.mock.restore();
    assert.deepEqual(stored(), { build: before, entries: [] });
    assert.deepEqual(await look(), FINE);
    assert.deepEqual([stored().build?.status, stored().entries.length], ["failed", 1]);
  });

  it("a slow look does not count a run again that a faster one has recorded together with a later one", async () => {
    await one();
    addRun(1);
    await look();
    clock = START + 20 * MINUTE;
    addFailed(5, {}, "npm error code E404\n");
    const last = addFailed(8, {}, "npm error code E404\n");
    const { fetch } = ctx;
    let isFirst = true;
    ctx.fetch = async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      if (isFirst && url.endsWith("/logs")) {
        isFirst = false;
        await watchBuilds(ctx);
      }
      return fetch(url, init);
    };
    assert.deepEqual(await watchBuilds(ctx), FINE);
    assert.equal(isFirst, false);
    assert.deepEqual([stored().entries.reduce((sum, { count }) => sum + count, 0), stored().build?.id], [2, last.id]);
  });

  it("a failure older than all that are kept is not asked for forever", async () => {
    await one();
    addRun(1);
    await look();
    clock = START + 300 * MINUTE;
    for (let i = 0; i < 20; i += 1) await serverRecords("d".repeat(40), 100 + i, `sebab ${i}`);
    const run = addFailed(5);
    assert.deepEqual(await look(), FINE);
    assert.deepEqual([stored().build?.id, stored().entries.length], [run.id, 20]);
  });

  it("two rounds at the same time record a failure once", async () => {
    await one();
    addRun(1);
    await look();
    addFailed(5);
    await Promise.all([watchBuilds(ctx), watchBuild(ctx, "toko"), watchBuilds(ctx)]);
    assert.deepEqual(stored().entries.map((entry) => entry.count), [1]);
  });

  it("the log cannot be asked for now: recorded in the next round, with its cause", async () => {
    await one();
    addRun(1);
    await look();
    addFailed(5, {}, "##[error]penanda-log\n");
    const saved = fs.readFileSync(file(), "utf8");
    github.hook = (request) => (request.path.endsWith("/logs") ? answer(429, { message: "x" }) : undefined);
    assert.match((await look())[0]?.problem ?? "", /batas permintaan/);
    assert.equal(fs.readFileSync(file(), "utf8"), saved);
    github.hook = () => undefined;
    assert.deepEqual(await look(), FINE);
    assert.match(stored().entries[0]?.evidence.join("\n") ?? "", /penanda-log/);
  });
});

describe("trouble with the log", () => {
  const unavailable = () => { github.hook = (request) => (request.path.endsWith("/logs") ? answer(502, {}) : undefined); };
  const busy = () => { github.storageHook = () => new Response(null, { status: 503 }); };
  const unreachable = () => { github.storageHook = (_method, url) => { throw new TypeError(url.href); }; };
  const missing = () => { github.hook = (request) => (request.path.endsWith("/logs") ? answer(404, { message: "Not Found" }) : undefined); };
  const healthy = () => { github.hook = () => undefined; github.storageHook = () => undefined; };

  /** A failed run that ended at minute 7, and the clock so long after that. @param {number} minutes */
  async function failedAgo(minutes) {
    await one();
    addRun(1);
    await look();
    clock = START + (7 + minutes - 1) * MINUTE;
    return addFailed(5, {}, "##[error]penanda-log\n");
  }

  for (const [label, trouble, ago] of /** @type {[string, () => void, number][]} */ ([["the API", unavailable, 5], ["a busy storage", busy, 5], ["an unreachable storage", unreachable, 9], ["a log that is not there yet", missing, 1]])) {
    it(`${label}: a problem, nothing is stored, and the next round has the cause`, async () => {
      const run = await failedAgo(ago);
      const saved = fs.readFileSync(file(), "utf8");
      trouble();
      const [result] = await look();
      assert.match(result?.problem ?? "", /^toko: /);
      assert.ok(!(result?.problem ?? "").includes(SIGNATURE));
      assert.equal(fs.readFileSync(file(), "utf8"), saved);
      healthy();
      assert.deepEqual(await look(), FINE);
      assert.deepEqual(stored().build, build(run, "failed"));
      assert.match(stored().entries[0]?.evidence.join("\n") ?? "", /penanda-log/);
    });
  }

  for (const [label, trouble, ago] of /** @type {[string, () => void, number][]} */ ([
    ["the API, for more than ten minutes", unavailable, 11], ["the storage, for more than ten minutes", unreachable, 11], ["a log that is not there after two minutes", missing, 3],
    ["a log that was deleted", () => { github.hook = (request) => (request.path.endsWith("/logs") ? answer(410, {}) : undefined); }, 0],
  ])) {
    it(`${label}: recorded without a cause`, async () => {
      const run = await failedAgo(ago);
      trouble();
      assert.deepEqual(await look(), FINE);
      assert.deepEqual(stored().build, build(run, "failed"));
      assert.deepEqual(stored().entries.map(({ rule, step, evidence }) => ({ rule, step, evidence })), [{ rule: null, step: "Pasang paket", evidence: [] }]);
    });
  }

  it("the limit of GitHub is no reason to give up, however long ago the run ended", async () => {
    await failedAgo(200);
    github.hook = (request) => (request.path.endsWith("/logs") ? answer(429, { message: "x" }) : undefined);
    assert.match((await look())[0]?.problem ?? "", /batas permintaan/);
    assert.deepEqual(stored().entries, []);
  });
});

describe("the time limit of a build", () => {
  /** A cancelled run whose job ran this long. @param {number} seconds @param {Record<string, unknown>} [job] */
  async function cancelledAfter(seconds, job = {}) {
    await one();
    addRun(1);
    await look();
    clock = START + 90 * MINUTE;
    const run = addRun(5, { conclusion: "cancelled", updated_at: githubTime(45) });
    const started = Date.parse(at(6));
    github.contents(7).jobs[run.id] = [{
      id: run.id * 10, name: "deploy / deploy", conclusion: "cancelled", started_at: new Date(started).toISOString(), completed_at: new Date(started + seconds * 1000).toISOString(),
      steps: [{ name: "Siapkan", conclusion: "success" }, { name: "Build", conclusion: "cancelled" }], ...job,
    }];
    github.contents(7).logs.set(run.id * 10, Buffer.from("baris terakhir\n"));
    return run;
  }
  const jobRequests = () => paths().filter((path) => path.endsWith("/jobs")).length;

  it("cancelled by GitHub after 30 minutes is a failure of its own kind", async () => {
    const run = await cancelledAfter(30 * 60 - 15);
    await look();
    assert.deepEqual(stored().build, build(run, "failed"));
    assert.deepEqual(stored().entries.map(({ rule, step, source }) => ({ rule, step, source })), [{ rule: "build-timeout", step: "Build", source: "github" }]);
    const saved = fs.readFileSync(file(), "utf8");
    await look();
    assert.equal(jobRequests(), 0);
    assert.equal(fs.readFileSync(file(), "utf8"), saved);
  });

  it("names the step that hung also when GitHub stopped the job by force and left that step in progress", async () => {
    await cancelledAfter(35 * 60, { steps: [
      { name: "Siapkan", status: "completed", conclusion: "success" }, { name: "Build", status: "in_progress", conclusion: null }, { name: "Bungkus paket", status: "pending", conclusion: null },
    ] });
    assert.deepEqual(await look(), FINE);
    assert.deepEqual(stored().entries.map(({ rule, step }) => ({ rule, step })), [{ rule: "build-timeout", step: "Build" }]);
  });

  for (const [label, seconds, job] of /** @type {[string, number, Record<string, unknown>][]} */ ([
    ["shorter", 30 * 60 - 16, {}],
    ["waited that long, and never began", 35 * 60, { steps: [] }],
    ["without times", 0, { started_at: null, completed_at: null }],
    ["one job had failed before somebody cancelled the run", 35 * 60, { conclusion: "failure" }],
  ])) {
    it(`${label}: stays cancelled, and its jobs are asked for once`, async () => {
      const run = await cancelledAfter(seconds, job);
      await look();
      assert.equal(jobRequests(), 1);
      assert.deepEqual(stored(), { build: build(run, "cancelled"), entries: [] });
      await look();
      assert.equal(jobRequests(), 0);
    });
  }

  it("a short cancelled run is not looked into", async () => {
    await one();
    addRun(1);
    await look();
    addRun(5, { conclusion: "cancelled" });
    await look();
    assert.equal(jobRequests(), 0);
    assert.equal(stored().build?.status, "cancelled");
  });

  it("GitHub says timed_out itself", async () => {
    await one();
    addRun(1);
    await look();
    clock = START + 60 * MINUTE;
    addFailed(5, { conclusion: "timed_out" });
    await look();
    assert.equal(stored().entries[0]?.rule, "build-timeout");
  });
});

describe("one broken part never stops the others", () => {
  /** main with toko, and a space with blog. */
  async function two() {
    await one();
    const { id } = await createSpace(ctx, { name: "Lain", limits: null });
    await connect(inSpace(ctx, id));
    addApp("blog", 8, id);
    addRun(1);
    addRun(1, {}, 8);
    return id;
  }

  it("spaces without GitHub, or frozen, are skipped without a request", async () => {
    const id = await two();
    await createSpace(ctx, { name: "Tanpa GitHub", limits: null });
    await updateSpace(ctx, id, { frozen: true });
    assert.deepEqual(await look(), FINE);
    assert.ok(!fs.existsSync(file("blog")));
    await watchBuild(ctx, "blog");
    assert.ok(!fs.existsSync(file("blog")));
    await updateSpace(ctx, id, { frozen: false });
    assert.deepEqual(await look(), [...FINE, { space: id, problem: null }]);
    assert.equal(stored("blog").build?.status, "ok");
  });

  it("a space without a linked app asks nothing", async () => {
    await connect();
    github.requests.length = 0;
    assert.deepEqual(await watchBuilds(ctx), FINE);
    assert.deepEqual(github.requests, []);
  });

  it("refused, limited, unreachable, or a broken file in one space becomes its problem; the other is still checked", async () => {
    const id = await two();
    const config = inSpace(ctx, id).paths.githubConfig;
    const saved = fs.readFileSync(config, "utf8");
    /** Only for the second space, whose App has another number. */
    fs.writeFileSync(config, saved.replace("4242", "4343"));
    const isOther = (/** @type {import("./fixtures/github.js").FakeRequest} */ { auth }) => JSON.parse(Buffer.from((auth ?? "").split(".")[1] ?? "", "base64url").toString() || "{}").iss === "4343";
    for (const [reply, expected] of /** @type {[() => Response, RegExp][]} */ ([
      [() => answer(401, { message: "Bad credentials" }), /sudah dihapus di GitHub/],
      [() => answer(429, { message: "x" }), /batas permintaan/],
      [() => { throw new TypeError("fetch failed"); }, /tidak dapat dihubungi/],
    ])) {
      fs.rmSync(file(), { force: true });
      github.hook = (request) => (request.path === "/app/installations" && isOther(request) ? reply() : undefined);
      const [main, other] = await look();
      assert.deepEqual([main], FINE);
      assert.equal(other?.space, id);
      assert.match(other?.problem ?? "", expected);
      assert.equal(stored().build?.status, "ok");
    }
    github.hook = () => undefined;
    fs.writeFileSync(config, "{");
    const [main, other] = await look();
    assert.deepEqual([main], FINE);
    assert.match(other?.problem ?? "", /rusak/);
  });

  it("one app with a strange or missing answer does not stop the rest of its space; the limit does", async () => {
    await one();
    for (const [name, repo] of /** @type {[string, number][]} */ ([["alpha", 21], ["bravo", 22], ["cinta", 23], ["delta", 24], ["echo", 25], ["foxtrot", 26]])) {
      addApp(name, repo);
      addRun(1, {}, repo);
    }
    const runsOf = (/** @type {number} */ repo, /** @type {() => Response} */ reply) => (/** @type {{ path: string }} */ { path }) => (path.startsWith(`/repositories/${repo}/actions/workflows`) ? reply() : undefined);
    for (const reply of [() => answer(200, { workflow_runs: "x" }), () => answer(502, {}), () => { throw new TypeError("fetch failed"); }]) {
      github.hook = runsOf(21, reply);
      assert.match((await look())[0]?.problem ?? "", /^alpha: /);
      for (const name of ["bravo", "foxtrot"]) assert.equal(stored(name).build?.status, "ok");
      for (const name of ["bravo", "foxtrot"]) fs.rmSync(file(name));
    }
    github.hook = (request) => (request.path.includes("/actions/workflows/") ? answer(429, { message: "x" }) : undefined);
    assert.match((await look())[0]?.problem ?? "", /batas permintaan/);
    assert.ok(github.requests.filter((r) => r.path.includes("/actions/workflows/")).length <= 4, "no more requests once GitHub says stop");
  });

  it("at most four requests at the same time, over all spaces", async () => {
    const id = await two();
    for (let i = 0; i < 6; i += 1) {
      addApp(`satu-${i}`, 30 + i);
      addApp(`dua-${i}`, 40 + i, id);
    }
    let open = 0;
    let most = 0;
    const { fetch } = ctx;
    ctx.fetch = async (/** @type {any[]} */ ...args) => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setImmediate(resolve));
      open -= 1;
      return fetch(...args);
    };
    await look();
    assert.equal(most, 4);
    assert.equal(paths().filter((path) => path.endsWith("/runs")).length, 14);
  });

  it("a broken list of spaces is a rejected promise, not an exception", async () => {
    fs.mkdirSync(env.paths.spaces, { recursive: true });
    const round = watchBuilds(ctx);
    await assert.rejects(round, /daftar ruang rusak/);
  });

  it("an unexpected error is told without its text, which goes to the journal", async () => {
    await one();
    addRun(1);
    const app = appPaths(env.paths, "toko");
    fs.mkdirSync(app.failures);
    fs.writeFileSync(`${app.failures}/x`, "");
    const [result] = await look();
    assert.match(result?.problem ?? "", /^toko: .*jurnal/);
    assert.ok(fake.calls.some((call) => call.startsWith("logger -t shiplite")));
  });

  it("the round ends after 60 seconds, also while GitHub keeps a request open; nothing half known is recorded", async (t) => {
    await one();
    addRun(1);
    await look();
    addFailed(5);
    clock = START + 200 * MINUTE; // long enough to give up on the log, but not because the round ends
    const saved = fs.readFileSync(file(), "utf8");
    const { fetch } = ctx;
    for (const stuck of ["/runs", "/jobs", "/logs", "/logs.txt"]) {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      /** @type {() => void} */
      let reached = () => {};
      const waiting = new Promise((resolve) => { reached = () => resolve(undefined); });
      ctx.fetch = (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
        if (!new URL(url).pathname.endsWith(stuck)) return fetch(url, init);
        reached();
        return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
      };
      const round = watchBuilds(ctx);
      await waiting;
      t.mock.timers.tick(59_999);
      assert.equal(await Promise.race([round, new Promise((resolve) => setImmediate(() => resolve("berjalan")))]), "berjalan");
      t.mock.timers.tick(1);
      assert.match((await round)[0]?.problem ?? "", /60 detik/, stuck);
      t.mock.timers.reset();
      assert.equal(fs.readFileSync(file(), "utf8"), saved, stuck);
    }
  });
});

describe("an app that changes during the round", () => {
  /** Let something happen while the runs of toko are asked for. @param {() => unknown} change @param {string} [part] */
  const during = (change, part = "/runs") => {
    let done = false;
    github.hook = (request) => {
      if (!done && request.path.startsWith("/repositories/7/") && request.path.endsWith(part)) {
        done = true;
        change();
      }
      return undefined;
    };
  };

  it("removed, registered again, moved, linked to another repository, or frozen: not written to", async () => {
    const register = () => {
      fs.rmSync(appPaths(env.paths, "toko").dir, { recursive: true, force: true });
      createAppAccount(ctx, "toko");
      writeAppOrigin(env.paths, "toko", { repo: { id: 7, fullName: "contoh/toko" } });
    };
    await one();
    const { id } = await createSpace(ctx, { name: "Lain", limits: null });
    await connect(inSpace(ctx, id));
    addFailed(5);
    /** @type {[string, () => unknown][]} */
    const changes = [
      ["removed", () => fs.rmSync(appPaths(env.paths, "toko").dir, { recursive: true })],
      ["removed without its data", () => fs.rmSync(appPaths(env.paths, "toko").registration)],
      ["registered again", () => { clock += 1000; register(); }],
      ["moved", () => writeMove(env.paths, "toko", { from: "main", to: id, unlink: false })],
      ["unlinked", () => writeAppOrigin(env.paths, "toko", { repo: null })],
      ["linked to another repository", () => writeAppOrigin(env.paths, "toko", { repo: { id: 8, fullName: "contoh/lain" } })],
    ];
    for (const [label, change] of changes) {
      for (const part of ["/runs", "/logs"]) {
        clock = START;
        register();
        clock = START + 10 * MINUTE;
        during(change, part);
        await watchBuilds(ctx);
        assert.ok(!fs.existsSync(file()), `${label} ${part}`);
      }
    }
  });

  it("a space that is frozen during the round is not written to", async () => {
    await one();
    const { id } = await createSpace(ctx, { name: "Lain", limits: null });
    await connect(inSpace(ctx, id));
    clock = START;
    addApp("blog", 8, id);
    clock = START + 10 * MINUTE;
    addFailed(5, {}, undefined, 8);
    /** @type {Promise<unknown> | null} */
    let freezing = null;
    const { fetch } = ctx;
    ctx.fetch = async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      if (url.includes("/repositories/8/") && freezing === null) await (freezing = updateSpace(ctx, id, { frozen: true }));
      return fetch(url, init);
    };
    await watchBuilds(ctx);
    assert.ok(!fs.existsSync(file("blog")));
  });

  it("the file is held by another process: a problem, and the failure is recorded in the next round", async () => {
    await one();
    addRun(1);
    await look();
    addFailed(5);
    const release = holdLock(appPaths(env.paths, "toko").failuresLock, "deploy");
    assert.match((await look())[0]?.problem ?? "", /^toko: kegagalan build belum dapat dicatat/);
    release();
    await look();
    assert.equal(stored().entries.length, 1);
  });
});

describe("watchBuild", () => {
  it("one app, with a token for its repository only", async () => {
    await one();
    addApp("blog", 8);
    addRun(1, {}, 8);
    const run = addFailed(1);
    clock += 5 * MINUTE;
    await watchBuild(ctx, "toko");
    assert.deepEqual(stored().build, build(run, "failed"));
    assert.equal(stored().entries.length, 1);
    assert.ok(!fs.existsSync(file("blog")));
    assert.deepEqual(github.requests.find((r) => r.path.endsWith("/access_tokens"))?.body, { repository_ids: [7], permissions: { actions: "read", contents: "read", metadata: "read" } });
  });

  it("not linked, or a space without GitHub: nothing; GitHub refusing is an error; an unknown app too", async () => {
    createAppAccount(ctx, "toko");
    await watchBuild(ctx, "toko");
    writeAppOrigin(env.paths, "toko", { repo: { id: 7, fullName: "contoh/toko" } });
    await watchBuild(ctx, "toko");
    assert.deepEqual(github.requests, []);
    await connect();
    await assert.rejects(watchBuild(ctx, "toko"), /belum dipasang/);
    await assert.rejects(watchBuild(ctx, "tidak-ada"), /belum terdaftar/);
  });

  it("gives up a lost build too, also when GitHub refuses", async () => {
    await one();
    for (const trouble of [() => answer(500, {}), () => answer(404, { message: "Not Found" })]) {
      fs.rmSync(file(), { force: true });
      github.hook = () => undefined;
      github.contents(7).runs = [];
      clock = START + 2 * MINUTE;
      addRun(1, { status: "in_progress", conclusion: null });
      await watchBuild(ctx, "toko");
      assert.equal(stored().build?.status, "running");
      github.hook = (request) => (request.path.endsWith("/runs") ? trouble() : undefined);
      clock = START + 122 * MINUTE;
      await watchBuild(ctx, "toko").catch((error) => assert.match(error.message, /bermasalah/));
      assert.equal(stored().build?.status, "cancelled");
    }
  });

  it("errors carry no token", async () => {
    await one();
    github.hook = (request) => (request.path.endsWith("/runs") ? answer(400, { message: `tolak ${request.auth}` }) : undefined);
    const error = await watchBuild(ctx, "toko").then(() => null, (reason) => reason);
    const [result] = await look();
    for (const token of github.tokens.keys()) assert.ok(!inspect([error, result], { depth: 9 }).includes(token));
    assert.match(result?.problem ?? "", /<rahasia>/);
  });
});
