// @ts-check
// failures.json of an app: its failed deployments, with the rule that recognised the cause, its values and the evidence,
// and its last build on GitHub. The words are made when it is read (explain), so that a later version can say it better.
// Nothing here may change how a deployment ends: recordFailure never throws.
import crypto from "node:crypto";
import fs from "node:fs";
import { connectionsOf, databasesOfApp } from "./databases.js";
import { cleanLog, evidence, failedStepLines, secretMasker, sharesSecret, TooManySecrets } from "./failure-log.js";
import { describe, diagnose } from "./failure-rules.js";
import { withLock } from "./lock.js";
import { appPaths, isRegistered, readActiveManifest, readState, registeredAt } from "./registry.js";
import { cutText, safeText } from "./safe-text.js";
import { inSpaceOf, knownFrozen } from "./spaces.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {{ paths: PlatformPaths, sys: System }} Context */
/** @typedef {import("./failure-rules.js").Facts} Facts */
/** @typedef {{ id: number, attempt: number, url: string }} BuildRun */

/**
 * @typedef {object} Failure
 * @property {string} id stays the same while the same cause repeats
 * @property {string} at ISO UTC, of the last time
 * @property {"github" | "server"} source
 * @property {string} sha
 * @property {string | null} title of the commit
 * @property {string | null} branch
 * @property {BuildRun | null} run
 * @property {string | null} step
 * @property {string | null} rule null = the cause is not known
 * @property {Record<string, string>} values
 * @property {string[]} evidence lines of the log, without secrets
 * @property {number} count how many times in a row
 */

/**
 * @typedef {object} Build
 * @property {number} id
 * @property {number} attempt
 * @property {"queued" | "running" | "ok" | "failed" | "cancelled"} status
 * @property {string} sha
 * @property {string | null} title
 * @property {string} url
 * @property {string} startedAt
 */

/** @typedef {{ build: Build | null, entries: Failure[] }} Failures entries: oldest first */

/**
 * @typedef {object} FailureInput
 * @property {"server" | "github"} source
 * @property {string} sha
 * @property {string | null} title
 * @property {string | null} branch
 * @property {BuildRun | null} run
 * @property {string | null} step
 * @property {string} at ISO
 * @property {string} text raw log; "" = there is none
 * @property {Partial<Facts>} facts
 */

const VERSION = 1;
const KEEP = 20;
const LOG_MAX_BYTES = 512 * 1024;
/** Far more than a real .env has. A member writes it, and to look for its secrets keeps the engine busy for every space. */
const ENV_MAX_BYTES = 512 * 1024;
const ENTRY_MAX_BYTES = 4096;
const TEXT_MAX_CHARS = 200;
const LOCK_WAIT_MS = 10_000;
const STATUSES = ["queued", "running", "ok", "failed", "cancelled"];

/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/** @param {unknown} value @returns {value is string} */
const isText = (value) => typeof value === "string";
/** @param {unknown} value */
const isTime = (value) => isText(value) && !Number.isNaN(Date.parse(value));
/** @param {unknown} value */
const isCount = (value) => Number.isSafeInteger(value) && Number(value) > 0;
/** @param {unknown} value */
const textOrNull = (value) => (isText(value) ? value : null);

/** @param {any} raw @returns {BuildRun | null} */
const runOf = (raw) => (isCount(raw?.id) && isCount(raw.attempt) && isText(raw.url) ? { id: raw.id, attempt: raw.attempt, url: raw.url } : null);

/** One stored record; null = it cannot be used. @param {any} raw @returns {Failure | null} */
function failureOf(raw) {
  if (!isText(raw?.id) || !isTime(raw.at) || !["github", "server"].includes(raw.source) || !isText(raw.sha)) return null;
  const { id, at, source, sha, values, evidence: lines } = raw;
  return {
    id,
    at,
    source,
    sha,
    title: textOrNull(raw.title),
    branch: textOrNull(raw.branch),
    run: runOf(raw.run),
    step: textOrNull(raw.step),
    rule: textOrNull(raw.rule),
    values: isObject(values) ? Object.fromEntries(Object.entries(values).filter(([, value]) => isText(value))) : {},
    evidence: Array.isArray(lines) ? lines.filter(isText) : [],
    count: isCount(raw.count) ? raw.count : 1,
  };
}

/** @param {any} raw @returns {Build | null} */
function buildOf(raw) {
  const run = runOf(raw);
  if (run === null || !STATUSES.includes(raw.status) || !isText(raw.sha) || !isTime(raw.startedAt)) return null;
  return { ...run, status: raw.status, sha: raw.sha, title: textOrNull(raw.title), startedAt: raw.startedAt };
}

/** @param {{ at: string }} a @param {{ at: string }} b */
const byTime = (a, b) => Date.parse(a.at) - Date.parse(b.at);

/** @param {string} file @returns {string | null} */
function textOf(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * What is known of an app. Missing, broken, or written by a newer version = nothing. What is older than the registration
 * belongs to an app that had this name before.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {Failures}
 */
export function readFailures(paths, name) {
  /** @type {any} */
  let stored = null;
  try {
    stored = JSON.parse(textOf(appPaths(paths, name).failures) ?? "null");
  } catch {
    // broken
  }
  if (stored?.version !== VERSION) return { build: null, entries: [] };
  const since = registeredAt(paths, name);
  const isOlder = (/** @type {string} */ at) => Date.parse(at) < since; // no when the time of registration is not known
  const build = buildOf(stored.build);
  const entries = (Array.isArray(stored.entries) ? stored.entries : []).map(failureOf).filter((/** @type {Failure | null} */ entry) => entry !== null && !isOlder(entry.at));
  return { build: build !== null && isOlder(build.startedAt) ? null : build, entries: entries.sort(byTime) };
}

/**
 * Read, change and write in one go. The newest 20 records stay. Nothing is written when nothing changed, or when the app
 * is not registered (any more).
 * @param {Context} ctx
 * @param {string} name
 * @param {(now: Failures) => Failures} change
 * @returns {Promise<void>}
 */
export async function updateFailures(ctx, name, change) {
  const { paths, sys } = ctx;
  if (!isRegistered(paths, name)) return;
  const app = appPaths(paths, name);
  const busy = () => "catatan kegagalan sedang ditulis proses lain; coba lagi nanti";
  await withLock(app.failuresLock, "deploy", { sys, waitMs: LOCK_WAIT_MS, busy }, async () => {
    if (!isRegistered(paths, name)) return;
    const { build, entries } = change(readFailures(paths, name));
    const text = `${JSON.stringify({ version: VERSION, build, entries: [...entries].sort(byTime).slice(-KEEP) }, null, 2)}\n`;
    if (text === textOf(app.failures)) return;
    // Always the same name, which the lock allows: the next one removes what a killed process left.
    const tmp = `${app.failures}.tmp`;
    try {
      fs.rmSync(tmp, { force: true });
      fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, app.failures);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });
}

/**
 * Did a version work after this failure, and begin at or before `until`? A deployment of the same commit that was still
 * under way when it failed counts as well: sent twice, the second is refused while the first makes that commit run.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {Pick<Failure, "at" | "sha">} failure
 * @param {string} [until]
 */
function workedSince(paths, name, { at, sha }, until) {
  const failed = Date.parse(at);
  const last = until === undefined ? Number.POSITIVE_INFINITY : Date.parse(until);
  return readState(appPaths(paths, name), name).history.some((entry) => {
    if (entry.result === "failed" || Date.parse(entry.at) > last) return false;
    return Date.parse(entry.at) > failed || (entry.sha === sha && Date.parse(entry.doneAt ?? "") >= failed);
  });
}

/**
 * The failure that still matters: the newest, unless a version worked after it.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {Failure | null}
 */
export function openFailure(paths, name) {
  const last = readFailures(paths, name).entries.at(-1);
  return last === undefined || workedSince(paths, name, last) ? null : last;
}

/**
 * The words for a failure, in this version of Shiplite.
 * @param {Failure} failure
 */
export function explain(failure) {
  const { id, at, source, sha, title: commitTitle, branch, rule, values, step, run, count, evidence: lines } = failure;
  const { title, text, fix, action } = describe(rule, values);
  // A rule or value that this version does not know gets the words of an unknown cause.
  const known = title !== describe(null, {}).title;
  // Nothing of the log was kept: its space is frozen, or its secrets could not be hidden.
  const advice = known || lines.length > 0 ? fix : "Buka log lengkapnya untuk melihat apa yang terjadi.";
  return { id, at, source, sha, commitTitle, branch, known, title, text, fix: advice, action, step, run, count, evidence: lines };
}

/**
 * Every value in a .env, as it is written and as systemd reads it: a log can show both. Line by line, because a name that
 * is there twice has two values, and a later line does not make the first one less secret. What stands in front of a
 * comment is a value of its own: systemd knows no comments there, and gives the app both together.
 * @param {string} text
 * @returns {Record<string, string>}
 */
function envValues(text) {
  /** @type {Record<string, string>} */
  const values = {};
  text.split("\n").forEach((line, number) => {
    const at = line.indexOf("=");
    if (at < 0 || /^\s*[#;]/.test(line)) return;
    const written = line.slice(at + 1).trim();
    const bare = written.replace(/^(["'])(.*)\1$/, "$2");
    const quoted = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/.exec(written);
    const first = quoted ? (quoted[1] ?? quoted[2] ?? "") : (written.split(/\s[#;]/)[0] ?? "").trim();
    const key = `${line.slice(0, at).trim()}_${number}`;
    for (const [name, value] of Object.entries({ [key]: bare, [`${key}_FIRST`]: first })) {
      values[name] = value;
      if (value.includes("\\")) values[`${name}_READ`] = value.replace(/\\(.)/g, "$1");
    }
  });
  return values;
}

/** Without the file there are no secrets in it; any other error, or too much text, means that they are not known. @param {string} file */
function envTextOf(file) {
  try {
    if (fs.statSync(file).size > ENV_MAX_BYTES) throw new Error(`.env lebih dari ${ENV_MAX_BYTES / 1024} KB`);
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === "ENOENT") return "";
    throw error;
  }
}

/**
 * What has the secrets of an app.
 * @param {Context} ctx
 * @param {string} name
 * @throws one of the places where its secrets are cannot be read, so nothing of a log may be kept
 */
function secretsOf(ctx, name) {
  const env = envValues(envTextOf(appPaths(ctx.paths, name).env));
  const passwords = databasesOfApp(inSpaceOf(ctx, name).paths, name).flatMap((database) => connectionsOf(database).map(({ password }) => password));
  return { env, passwords, domains: readActiveManifest(ctx.paths, name)?.domains ?? [], name };
}

/** What hides the secrets of an app. @param {Context} ctx @param {string} name */
const maskerFor = (ctx, name) => secretMasker(secretsOf(ctx, name));

/**
 * Hidden before and after: a secret can have a character that is taken out, and one that is put in the middle of it.
 * @param {(text: string) => string} mask
 * @param {string} text
 */
const safeAndHidden = (mask, text) => mask(safeText(mask(text)));

/**
 * A message of Shiplite itself for the history of an app. It should have no secrets, so they are not hidden when they are
 * not known. It can quote a package, so it never has commands for a terminal.
 * @param {Context} ctx
 * @param {string} name
 * @param {string} text
 */
export function withoutSecrets(ctx, name, text) {
  try {
    return safeAndHidden(maskerFor(ctx, name), text);
  } catch {
    return safeText(text);
  }
}

/** The end of a log. Its first line is left out when it can be a part of one, which could start in the middle of a secret. @param {string} text */
function endOf(text) {
  const bytes = Buffer.from(text);
  if (bytes.length < LOG_MAX_BYTES) return text;
  const end = bytes.subarray(-LOG_MAX_BYTES).toString("utf8");
  const at = end.indexOf("\n");
  return at < 0 ? "" : end.slice(at + 1);
}

/** @param {Context} ctx @param {string} name @param {string} what @param {unknown} error */
function toJournal({ sys }, name, what, error) {
  try {
    const reason = cutText(safeText(String(error instanceof Error ? error.message : error)), 300);
    sys.run("logger", ["-t", "shiplite"], { input: `[failures] ${name}: ${what}: ${reason}\n` });
  } catch {
    // There is nobody left to tell.
  }
}

/** @param {(text: string) => string} mask @param {string | null} text */
const shortText = (mask, text) => (text === null ? null : cutText(safeAndHidden(mask, text), TEXT_MAX_CHARS));

/** What the health check of a deployment would tell. */
const NOT_CHECKED = { healthStatus: null, ended: false };

/**
 * What a log says: the rule and its values, and the lines that show it.
 * @param {(text: string) => string} mask
 * @param {FailureInput} input
 * @returns {Pick<Failure, "rule" | "values" | "evidence">}
 */
function causeOf(mask, { source, text, facts, step }) {
  // Hidden before the lines are cut: half a secret is not recognised any more.
  const all = cleanLog(mask(endOf(text)));
  const lines = source === "github" ? failedStepLines(all) : all;
  /** @type {Facts} */
  const known = { ...NOT_CHECKED, step, ports: [], port: null, oom: false, exitCode: null, ...facts, error: facts.error == null ? null : mask(facts.error) };
  const found = diagnose(source, lines, known);
  return { rule: found?.rule ?? null, values: found?.values ?? {}, evidence: text === "" ? [] : evidence(lines, found?.at ?? null) };
}

/**
 * The cause without a line of the log, for an app with more secrets than can be hidden. It is only named when no secret is
 * in its values.
 * @param {Context} ctx
 * @param {string} name
 * @param {FailureInput} input
 * @returns {Pick<Failure, "rule" | "values" | "evidence">}
 */
function causeAlone(ctx, name, input) {
  // Secrets that are known by their shape are hidden all the same.
  const { rule, values } = causeOf(secretMasker({ env: {}, passwords: [], domains: [] }), input);
  return sharesSecret(secretsOf(ctx, name), Object.values(values)) ? { rule: null, values: {}, evidence: [] } : { rule, values, evidence: [] };
}

/**
 * Lines of evidence go until the record is small enough: the cause is near the first ones, and when it is not known the
 * last ones say the most.
 * @param {Failure} entry
 * @returns {Failure}
 */
function fitted(entry) {
  const lines = [...entry.evidence];
  while (lines.length > 0 && Buffer.byteLength(JSON.stringify({ ...entry, evidence: lines })) > ENTRY_MAX_BYTES) {
    if (entry.rule === null) lines.shift();
    else lines.pop();
  }
  return { ...entry, evidence: lines };
}

/**
 * Is it the same cause? Two that are not known are only the same when their evidence is.
 * @param {Failure} a
 * @param {Failure} b
 */
function isSame(a, b) {
  if (a.source !== b.source || a.rule !== b.rule) return false;
  if (a.rule === null) return a.step === b.step && a.evidence.length > 0 && a.evidence.join("\n") === b.evidence.join("\n");
  const sorted = (/** @type {Record<string, string>} */ values) => JSON.stringify(Object.entries(values).sort(([x], [y]) => (x < y ? -1 : 1)));
  return sorted(a.values) === sorted(b.values);
}

/**
 * Recognise and store a failed deployment. Never throws; what goes wrong is in the journal. In a frozen space nothing of
 * the log is kept.
 * @param {Context} ctx
 * @param {string} name
 * @param {FailureInput} input
 * @returns {Promise<void>}
 */
export async function recordFailure(ctx, name, input) {
  try {
    const { paths } = ctx;
    if (!isRegistered(paths, name) || Date.parse(input.at) < registeredAt(paths, name)) return;
    /** @type {Pick<Failure, "rule" | "values" | "evidence">} */
    let cause = { rule: null, values: {}, evidence: [] };
    let mask = (/** @type {string} */ text) => text;
    const shown = knownFrozen(paths, name) ? { ...input, text: "" } : input;
    try {
      mask = maskerFor(ctx, name);
      cause = causeOf(mask, shown);
    } catch (error) {
      toJournal(ctx, name, "log tidak disimpan", error);
      if (error instanceof TooManySecrets) cause = causeAlone(ctx, name, shown);
    }
    const { source, sha, run, at } = input;
    const entry = fitted({
      id: crypto.randomBytes(6).toString("hex"),
      at: new Date(at).toISOString(),
      source,
      sha,
      title: shortText(mask, input.title),
      branch: shortText(mask, input.branch),
      run,
      step: shortText(mask, input.step),
      ...cause,
      count: 1,
    });
    await updateFailures(ctx, name, ({ build, entries }) => {
      // Two rounds can look at the same build.
      if (run !== null && entries.some((other) => other.run?.id === run.id && other.run.attempt === run.attempt)) return { build, entries };
      const before = entries.filter((other) => Date.parse(other.at) <= Date.parse(entry.at)).at(-1);
      if (before === undefined || !isSame(before, entry) || workedSince(paths, name, before, entry.at)) return { build, entries: [...entries, entry] };
      return { build, entries: entries.map((other) => (other === before ? { ...entry, id: before.id, count: before.count + 1 } : other)) };
    });
  } catch (error) {
    toJournal(ctx, name, "kegagalan tidak dicatat", error);
  }
}
