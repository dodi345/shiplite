// @ts-check
// The last build of every linked app on GitHub, and why it failed. A build that fails there never reaches this server, so
// the server has to ask: every five minutes for all apps (watchBuilds), and more often for the app whose page is open
// (watchBuild).
//
// Runs are handled from old to new, up to the first one that has not ended: deployments of one repository wait for each
// other, so a build that waits must not hide the one that still runs. What is stored as `build` is therefore the last run
// that was handled, and everything after it is new. What GitHub answers is not trusted.
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DeployError } from "./errors.js";
import { readFailures, recordFailure, updateFailures } from "./failures.js";
import { GithubError, githubUrl, isId, oneLine, unknownAnswer } from "./github.js";
import { hasGithub, withInstallationToken, withRepoToken } from "./github-admin.js";
import { deploysAt, failedJob, JOB_LIMIT_MS, shaOf } from "./github-setup.js";
import { LockBusyError, withLock } from "./lock.js";
import { repoFiles } from "./repo-files.js";
import { appPaths, isRegistered, readAppOrigin, readState, registeredAt } from "./registry.js";
import { appsOf, inFrozenSpace, inSpace, ownerOf, readSpaces, spaceOf } from "./spaces.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./github.js").RepoClient} RepoClient */
/** @typedef {import("./github-admin.js").GithubContext} GithubContext */
/** @typedef {import("./failures.js").Build} Build */
/** @typedef {import("./failures.js").Failures} Failures */
/** @typedef {{ build: Build, branch: string | null, endedAt: string, timedOut: boolean }} Run endedAt: only means something once it ended */
/** @typedef {{ name: string, space: string, repo: number | null, workflow: string, since: number }} WatchedApp workflow: file name; since: its registration, in ms */
/** @typedef {NonNullable<Awaited<ReturnType<typeof failedJob>>>} Job */
/** @typedef {{ app: WatchedApp, known: Build | null, client: RepoClient, repoPath: string, signal: AbortSignal }} Look known: the build that was stored when it began */

/** @type {import("./github.js").Permissions} */
const READ_BUILDS = { actions: "read", contents: "read", metadata: "read" };
const RUNS = 5;
const MAX_PARALLEL = 4;
const ROUND_MS = 60_000;
const MAX_TITLE = 120;
/** A log can be missing just after a run ended. */
const LOG_READY_MS = 2 * 60_000;
/** Longer trouble with the log does not keep the failure itself from being told. */
const LOG_GIVE_UP_MS = 10 * 60_000;
/** A build that GitHub does not tell anything about any more. The job itself may take 30 minutes. */
const BUILD_LOST_MS = 2 * 60 * 60_000;
/** Other ways to end, such as "cancelled" and "skipped", say nothing about the app. */
const FAILED = ["failure", "timed_out", "startup_failure"];

/** Thrown inside updateFailures: what was read before is no longer true, so nothing may be written. */
class Outdated extends Error {}

/** @param {Build} build */
const hasEnded = ({ status }) => status !== "queued" && status !== "running";

/** Order of two runs. GitHub gives whole seconds, so two can start at the same time. @param {Build} a @param {Build} b */
const byStart = (a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.id - b.id;

// ---- What GitHub says ------------------------------------------------------------------------

/** @param {any} run @returns {Build["status"]} */
function statusOf({ status, conclusion }) {
  if (status !== "completed") return status === "in_progress" ? "running" : "queued";
  if (conclusion === "success") return "ok";
  return FAILED.includes(conclusion) ? "failed" : "cancelled";
}

/** @param {unknown} time */
function isoOf(time) {
  const ms = typeof time === "string" ? Date.parse(time) : Number.NaN;
  if (Number.isNaN(ms)) throw unknownAnswer("waktu workflow");
  return new Date(ms).toISOString();
}

/** @param {any} raw @returns {Run} */
function runOf(raw) {
  const { id, run_attempt: attempt = 1, head_branch: branch, head_commit: commit } = raw;
  if (!isId(id) || !isId(attempt)) throw unknownAnswer("workflow");
  const startedAt = isoOf(raw.run_started_at ?? raw.created_at);
  const [title = ""] = typeof commit?.message === "string" ? commit.message.split("\n") : [];
  return {
    build: {
      id,
      attempt,
      status: statusOf(raw),
      sha: shaOf(raw.head_sha),
      title: oneLine(title).slice(0, MAX_TITLE).toWellFormed().trim() || null,
      url: githubUrl(raw.html_url),
      startedAt,
    },
    // Only a name that can be used as it is: a cleaned one would be another branch.
    branch: typeof branch === "string" && branch !== "" && branch.length <= 255 && oneLine(branch) === branch ? branch : null,
    endedAt: isoOf(raw.updated_at ?? startedAt),
    timedOut: raw.conclusion === "timed_out",
  };
}

/**
 * The last runs of the workflow of an app in this very repository, since the app was registered, from old to new.
 * @param {RepoClient} client
 * @param {string} repoPath
 * @param {string} workflow file name
 * @param {number} since
 * @returns {Promise<{ runs: Run[], complete: boolean } | null>} complete: GitHub has no older ones; null = it does not
 *   know the workflow, or the repository is not allowed
 */
async function lastRuns(client, repoPath, workflow, since) {
  let raw;
  try {
    raw = await client.request("GET", `${repoPath}/actions/workflows/${workflow}/runs`, { query: { per_page: String(RUNS) } });
  } catch (error) {
    if (error instanceof GithubError && error.status === 404) return null;
    throw error;
  }
  if (!Array.isArray(raw?.workflow_runs)) throw unknownAnswer("daftar workflow");
  const repo = Number(repoPath.split("/").at(-1));
  const own = raw.workflow_runs.filter((/** @type {any} */ run) => run?.head_repository?.id === repo && run.event !== "pull_request").map(runOf);
  const runs = own.filter((/** @type {Run} */ { build }) => !(Date.parse(build.startedAt) < since));
  return { runs: runs.sort((/** @type {Run} */ a, /** @type {Run} */ b) => byStart(a.build, b.build)), complete: raw.workflow_runs.length < RUNS };
}

// ---- One app ---------------------------------------------------------------------------------

/** @param {PlatformPaths} paths @param {string} name @param {string} space @returns {WatchedApp | null} null = not in this space */
function watchedApp(paths, name, space) {
  if (ownerOf(paths, name) !== space) return null;
  const { repo } = readAppOrigin(paths, name);
  return { name, space, repo: repo?.id ?? null, workflow: repoFiles(name, repo?.separate === true).workflowName, since: registeredAt(paths, name) };
}

/** Whether this is still the app that GitHub was asked about, and may be written to. @param {PlatformPaths} paths @param {WatchedApp} app */
const isUnchanged = (paths, app) => isRegistered(paths, app.name) && isDeepStrictEqual(watchedApp(paths, app.name, app.space), app) && !inFrozenSpace(paths, app.name);

/**
 * Store what was found, if nobody else did: another round, or an open page, can look at the same app.
 * @param {GithubContext} ctx
 * @param {WatchedApp} app
 * @param {Build | null} known the build that was stored when this look began
 * @param {(now: Failures) => Failures} change
 * @returns {Promise<boolean>} false = outdated, nothing was written
 */
async function claim(ctx, app, known, change) {
  try {
    let claimed = false;
    await updateFailures(ctx, app.name, (now) => {
      if (!isUnchanged(ctx.paths, app) || !isDeepStrictEqual(now.build, known)) throw new Outdated();
      claimed = true;
      return change(now);
    });
    return claimed;
  } catch (error) {
    if (error instanceof Outdated) return false;
    throw error;
  }
}

/**
 * Give the record that is already there for this run its run: the server refused the deployment itself and knows why.
 * @param {Failures["entries"]} entries
 * @param {Build} build
 * @returns {Failures["entries"] | null} null = there is none
 */
function withRun(entries, { id, attempt, url, sha, startedAt }) {
  const isThis = (/** @type {import("./failures.js").BuildRun | null} */ run) => run?.id === id && run.attempt === attempt;
  const own =
    entries.find(({ run }) => isThis(run)) ??
    entries.find(({ source, sha: failed, at, run }) => source === "server" && failed === sha && run === null && Date.parse(at) >= Date.parse(startedAt));
  return own === undefined ? null : entries.map((entry) => (entry === own ? { ...entry, run: { id, attempt, url } } : entry));
}

/** Results in the history of this server for the commit of a run, since that run began. @param {PlatformPaths} paths @param {string} name @param {Build} build */
const resultsOf = (paths, name, { sha, startedAt }) =>
  readState(appPaths(paths, name), name).history.filter((entry) => entry.sha === sha && Date.parse(entry.at) >= Date.parse(startedAt)).map(({ result }) => result);

/**
 * The records as they are when this run needs no new one: it has one, the server recorded it (the record itself can name
 * a later commit by now, because a repeated cause is one record), or its version became active after all.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {Failures["entries"]} entries
 * @param {Build} build
 * @returns {Failures["entries"] | null} null = it needs one
 */
function settled(paths, name, entries, build) {
  const results = resultsOf(paths, name, build);
  return withRun(entries, build) ?? (results.includes("failed") || results.includes("ok") ? entries : null);
}

/**
 * @param {GithubContext} ctx
 * @param {Look} look
 * @param {number} job
 * @param {string} endedAt
 * @returns {Promise<string>} "" = there is no log, now or later
 * @throws {GithubError} the next round may get it
 */
async function logOf(ctx, { client, repoPath, signal }, job, endedAt) {
  try {
    return (await client.jobLog(`${repoPath}/actions/jobs/${job}/logs`)) ?? "";
  } catch (error) {
    const age = ctx.sys.now().getTime() - Date.parse(endedAt);
    if (signal.aborted || !(error instanceof GithubError) || refusesAll(error)) throw error;
    if (age > LOG_GIVE_UP_MS || (error.code === "not_found" && age >= LOG_READY_MS)) return "";
    throw error;
  }
}

/**
 * Hold the lock for recording failures of an app. Another look that has it is storing the same runs.
 * @param {GithubContext} ctx
 * @param {WatchedApp} app
 * @param {() => Promise<boolean>} fn
 * @returns {Promise<boolean>} false = it is held
 */
async function whileRecording({ paths, sys }, { name }, fn) {
  let isMine = false;
  try {
    return await withLock(path.join(appPaths(paths, name).dir, ".builds.lock"), "github", { sys, waitMs: 0, busy: () => "build sedang diperiksa proses lain" }, () => {
      isMine = true;
      return fn();
    });
  } catch (error) {
    if (error instanceof LockBusyError && !isMine) return false;
    throw error;
  }
}

/**
 * Store a run that failed: first its record, then the build. A process that ends in between leaves a record with this run
 * and attempt, which is not made again. Everything is asked from GitHub before that: when that does not work, nothing is
 * stored and the next round tries again.
 * @param {GithubContext} ctx
 * @param {Look} look
 * @param {Run} run
 * @param {Job | null} job null = not asked for yet
 * @returns {Promise<boolean>} like claim
 */
async function storeFailure(ctx, look, { build, branch, endedAt, timedOut }, job) {
  const { app, known, client, repoPath } = look;
  const { paths } = ctx;
  const isSettled = () => settled(paths, app.name, readFailures(paths, app.name).entries, build) !== null;
  const needsRecord = !isSettled();
  let text = "";
  if (needsRecord) {
    job ??= await failedJob(client, repoPath, build.id);
    if (job !== null) text = await logOf(ctx, look, job.id, endedAt);
  }
  if (!isUnchanged(paths, app)) return false;
  return whileRecording(ctx, app, async () => {
    if (!isDeepStrictEqual(readFailures(paths, app.name).build, known)) return false;
    if (!isSettled()) {
      if (!needsRecord) return false; // the record was there a moment ago
      const { id, attempt, url, sha, title } = build;
      // GitHub's clock can be ahead. A version that works from now on must count as later.
      const now = ctx.sys.now().getTime();
      const at = new Date(Math.min(Date.parse(endedAt), now)).toISOString();
      const facts = { timedOut: timedOut || job?.timedOut === true };
      await recordFailure(ctx, app.name, { source: "github", sha, title, branch, run: { id, attempt, url }, step: job?.step ?? null, at, text, facts });
      // It tells the journal only. One that is older than all that are kept is never there, so this ends.
      if (!isSettled() && now - Date.parse(endedAt) <= LOG_GIVE_UP_MS) throw new DeployError("kegagalan build belum dapat dicatat; penyebabnya ada di jurnal server (journalctl -t shiplite)");
    }
    return claim(ctx, app, known, ({ entries }) => ({ build, entries: settled(paths, app.name, entries, build) ?? entries }));
  });
}

/** @param {PlatformPaths} paths @param {string} name @param {string} time */
const workedAfter = (paths, name, time) => readState(appPaths(paths, name), name).history.some(({ result, at }) => result !== "failed" && Date.parse(at) > Date.parse(time));

/**
 * Whether a run says more than the build that is stored. One that was given up can turn out to live.
 * @param {Build} build
 * @param {Build} known
 */
function isNews(build, known) {
  if (build.id !== known.id || build.attempt !== known.attempt) return byStart(build, known) > 0;
  return !hasEnded(known) || (known.status === "cancelled" && build.status !== "cancelled");
}

/**
 * @param {GithubContext} ctx
 * @param {WatchedApp} app
 * @param {RepoClient} client
 * @param {AbortSignal} signal
 * @returns {Promise<boolean>} false = GitHub says nothing about a build that is stored as not ended
 */
async function watchApp(ctx, app, client, signal) {
  const repoPath = `/repositories/${app.repo}`;
  let { build: known } = readFailures(ctx.paths, app.name);
  const found = await lastRuns(client, repoPath, app.workflow, app.since);
  if (found === null) return false;
  const { runs, complete } = found;
  const before = known;
  // The first look says nothing about older builds: they could be from long ago.
  const fresh = before === null ? runs.slice(-1) : runs.filter(({ build }) => isNews(build, before));
  for (const run of fresh) {
    const { build } = run;
    if (build.id !== known?.id && !(await deploysAt(client, { path: repoPath }, build.sha, app.workflow))) continue;
    if (!isDeepStrictEqual(build, known)) {
      const look = { app, known, client, repoPath, signal };
      const stoppedLate = build.status === "cancelled" && Date.parse(run.endedAt) - Date.parse(build.startedAt) >= JOB_LIMIT_MS;
      const job = stoppedLate ? await failedJob(client, repoPath, build.id) : null;
      if (job?.timedOut) build.status = "failed";
      const isFailure = build.status === "failed" && !(known === null && workedAfter(ctx.paths, app.name, run.endedAt));
      const stored = isFailure ? await storeFailure(ctx, look, run, job) : await claim(ctx, app, known, (now) => ({ ...now, build }));
      if (!stored) return true; // another look has stored more
    }
    if (!hasEnded(build)) return true;
    known = build;
  }
  // Deleted on GitHub while it ran: it will never end.
  const isGone = before !== null && !hasEnded(before) && fresh.length === 0 && (complete || runs.some(({ build }) => byStart(build, before) < 0));
  if (isGone) await claim(ctx, app, before, (now) => ({ ...now, build: { ...before, status: "cancelled" } }));
  return isGone || known !== before;
}

/** Give up a build that has not ended for hours, and that GitHub told nothing about just now. @param {GithubContext} ctx @param {WatchedApp} app */
async function giveUpBuild(ctx, app) {
  const { build } = readFailures(ctx.paths, app.name);
  if (build === null || hasEnded(build) || ctx.sys.now().getTime() - Date.parse(build.startedAt) <= BUILD_LOST_MS) return;
  await claim(ctx, app, build, (now) => ({ ...now, build: { ...build, status: "cancelled" } }));
}

// ---- A round ---------------------------------------------------------------------------------

/**
 * Run fn with a ctx whose requests to GitHub all end when the round does.
 * @template T
 * @param {GithubContext} ctx
 * @param {(ctx: GithubContext, signal: AbortSignal) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function inRound(ctx, fn) {
  const end = new AbortController();
  const late = () => end.abort(new GithubError(`pemeriksaan build di GitHub dihentikan setelah ${ROUND_MS / 1000} detik`, "network"));
  const timer = setTimeout(late, ROUND_MS);
  const fetchFn = ctx.fetch ?? fetch;
  /** @type {typeof fetch} */
  const limited = async (input, init) => {
    end.signal.throwIfAborted();
    return fetchFn(input, { ...init, signal: AbortSignal.any([end.signal, ...(init?.signal ? [init.signal] : [])]) });
  };
  try {
    return await fn({ ...ctx, fetch: limited }, end.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs at most `max` functions at the same time; the others wait for their turn. Not to be used inside itself. @param {number} max */
function createQueue(max) {
  let free = max;
  /** @type {(() => void)[]} */
  const waiting = [];
  /** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
  return async (fn) => {
    if (free > 0) free -= 1;
    else await new Promise((resolve) => waiting.push(() => resolve(undefined)));
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next === undefined) free += 1;
      else next();
    }
  };
}

/** What people read about an error. The text of an unexpected one is only in the journal. @param {GithubContext} ctx @param {string} what @param {unknown} error */
function problemOf({ sys }, what, error) {
  if (error instanceof DeployError) return error.message;
  const reason = String(error instanceof Error ? error.message : error).slice(0, 300);
  sys.run("logger", ["-t", "shiplite"], { input: `[builds] ${what}: ${reason}\n` });
  return "pemeriksaan build di GitHub gagal; penyebabnya ada di jurnal server (journalctl -t shiplite)";
}

/** Whether asking for the next app of the space makes no sense: GitHub refuses all of them. @param {unknown} error */
const refusesAll = (error) => error instanceof GithubError && ["unauthorized", "rate_limited", "suspended"].includes(error.code);

/**
 * @param {GithubContext} outer
 * @param {string} space
 * @param {ReturnType<typeof createQueue>} queue
 * @param {AbortSignal} signal
 * @returns {Promise<{ space: string, problem: string | null } | null>} null = the space has no GitHub
 */
async function watchSpace(outer, space, queue, signal) {
  /** Apps that GitHub told about. @type {Set<string>} */
  const seen = new Set();
  /** @type {WatchedApp[]} */
  let apps = [];
  try {
    const ctx = inSpace(outer, space);
    apps = appsOf(ctx.paths, space).flatMap((name) => watchedApp(ctx.paths, name, space) ?? []);
    if (!hasGithub(ctx.paths)) return null;
    const linked = apps.filter(({ repo }) => repo !== null);
    if (linked.length === 0) return { space, problem: null };
    const client = await queue(() => withInstallationToken(ctx, READ_BUILDS, (opened) => opened));
    /** @type {string | null} */
    let stopped = null;
    const problems = await Promise.all(
      linked.map((app) =>
        queue(async () => {
          if (stopped !== null) return null;
          try {
            if (await watchApp(ctx, app, client, signal)) seen.add(app.name);
            return null;
          } catch (error) {
            const problem = problemOf(ctx, app.name, error);
            if (signal.aborted || refusesAll(error)) stopped ??= problem;
            return `${app.name}: ${problem}`;
          }
        }),
      ),
    );
    return { space, problem: stopped ?? problems.find((problem) => problem !== null) ?? null };
  } catch (error) {
    return { space, problem: problemOf(outer, space, error) };
  } finally {
    for (const app of apps.filter(({ name }) => !seen.has(name))) {
      try {
        await giveUpBuild(outer, app);
      } catch (error) {
        problemOf(outer, app.name, error); // for the journal
      }
    }
  }
}

/**
 * Look at the last build of every linked app, in all spaces that are not frozen. Two requests per space and one per app
 * when nothing happened.
 * @param {GithubContext} ctx
 * @returns {Promise<{ space: string, problem: string | null }[]>} the spaces with GitHub; problem: the first one, the
 *   other apps and spaces were still looked at
 * @throws {DeployError} the list of spaces is broken
 */
export async function watchBuilds(ctx) {
  const spaces = readSpaces(ctx.paths).filter(({ frozen }) => !frozen);
  return inRound(ctx, async (limited, signal) => {
    const queue = createQueue(MAX_PARALLEL);
    const results = await Promise.all(spaces.map(({ id }) => watchSpace(limited, id, queue, signal)));
    return results.filter((result) => result !== null);
  });
}

/**
 * Look at the last build of one app now. Nothing is asked for an app without a repository, or in a space that is frozen
 * or has no GitHub.
 * @param {GithubContext} ctx
 * @param {string} name
 * @returns {Promise<void>}
 * @throws {DeployError} the app is not registered, or GitHub refuses or cannot be reached
 */
export async function watchBuild(ctx, name) {
  const space = spaceOf(ctx.paths, name);
  const app = watchedApp(ctx.paths, name, space);
  if (app === null || inFrozenSpace(ctx.paths, name)) return;
  let isSeen = false;
  try {
    await inRound(inSpace(ctx, space), async (limited, signal) => {
      if (app.repo === null || !hasGithub(limited.paths)) return;
      isSeen = await withRepoToken(limited, app.repo, READ_BUILDS, (client) => watchApp(limited, app, client, signal));
    });
  } finally {
    if (!isSeen) await giveUpBuild(ctx, app);
  }
}
