// Fake GitHub for release/e2e-github.sh: the API that the engine calls, and the parts a person does on github.com.
//
//   serve <port> <folder>      API on 127.0.0.1:<port>; control on the Unix socket <folder>/control.sock
//   serve <port> <folder> <login>...
//                              several people on the same API, each with their own App, key and repositories; control of
//                              each on <folder>/<login>/control.sock
//   <action> <folder>          one control request: JSON on stdin (empty = {}), JSON answer on stdout
//
// The API is engine/test/fixtures/github.js, which checks what the real one checks: JWT signature and age, tokens limited
// to one repository and to the permissions asked for, secrets that only the private key opens, and git objects with real
// shas. Here it answers over HTTP, so the engine's own client, systemd unit and job unit are in the path.
//
// The log of a build is what the build machine wrote to <folder>/run-<id>.log, in GitHub's own form (githubLog). GitHub
// keeps logs in other storage and answers with a signed address; here that is /storage on the same port, and an address
// works for one download within a minute.
//
// Control actions (see ACTIONS): create-app, install, repo, file, push, merge, forget-secrets, state, secrets. The build
// machine (runner/runner.mjs) uses next, step and done. The socket is only for the user who runs the test: it hands out
// secrets.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";

const FIXTURE = "../../engine/test/fixtures/github.js";
const LOGIN = "contoh";
/** Those of Shiplite; a repository can have others, which this test does not run. */
export const WORKFLOWS = /^\.github\/workflows\/deploy(?:-[a-z0-9-]+)?\.yml$/;
const SHARED_WORKFLOW = "dodi345/shiplite/.github/workflows/deploy.yml@v0";
const SHARED_FILE = path.join(import.meta.dirname, "../../.github/workflows/deploy.yml");
/** GitHub allows 34 characters for the name of an App. */
const MAX_APP_NAME = 34;
/** How long the signed address of a log works. */
const SIGNED_MS = 60_000;

/** YAML as GitHub reads it. PyYAML follows YAML 1.1, where the key "on" means true. @param {string} yaml */
export function parseYaml(yaml) {
  const script = "import json, sys, yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())))";
  const parsed = JSON.parse(execFileSync("/usr/bin/python3", ["-c", script], { input: yaml, encoding: "utf8" }));
  return { ...parsed, on: parsed.on ?? parsed.true };
}

/** @param {string} message @returns {never} */
function refuse(message) {
  throw new Error(message);
}

/**
 * GitHub does not start a called workflow whose secrets do not match its `workflow_call`.
 * @param {unknown} passed `secrets` of the calling job @param {any} shared the called workflow
 */
export function checkPassedSecrets(passed, shared) {
  if (typeof passed === "string") refuse(`secrets: ${passed} is not a list`);
  const names = Object.keys(passed ?? {});
  const known = shared.on.workflow_call.secrets;
  for (const name of names) if (!(name in known)) refuse(`secret ${name} is not defined in the called workflow`);
  for (const [name, { required }] of Object.entries(known)) if (required && !names.includes(name)) refuse(`secret ${name} is required by the called workflow`);
}

/**
 * The inputs of a called workflow: what the caller passes, and otherwise its defaults.
 * @param {Record<string, unknown> | undefined} passed `with` of the calling job @param {any} shared the called workflow
 * @returns {Record<string, string>}
 */
export function passedInputs(passed = {}, shared) {
  const known = shared.on.workflow_call.inputs ?? {};
  for (const name of Object.keys(passed)) if (!(name in known)) refuse(`input ${name} is not defined in the called workflow`);
  return Object.fromEntries(Object.entries(known).map(([name, { default: value }]) => [name, String(passed[name] ?? value ?? "")]));
}

/**
 * Whether a push that changes these files starts a workflow with this `paths`. Only the patterns Shiplite writes: a file,
 * a folder with /** at its end, and a backslash before a special character.
 * @param {string[] | undefined} paths @param {string[]} changed
 */
export function startsFor(paths, changed) {
  if (paths === undefined) return true;
  return paths.some((pattern) => {
    const folder = pattern.endsWith("/**");
    const plain = (folder ? pattern.slice(0, -2) : pattern).replace(/\\(.)|([*?+[!])/g, (_, escaped, special) => (special ? refuse(`pattern in paths that this test does not know: ${pattern}`) : escaped));
    return changed.some((file) => (folder ? file.startsWith(plain) : file === plain));
  });
}

/** @typedef {{ name: string, startedAt: number, endedAt: number }} StepTime in ms */

/**
 * The log of a job as GitHub gives it: a time before every line, the script and the variables of a step in a group, errors
 * with ##[error], and *** for the values of secrets. The build machine does not write down with which code a step ended,
 * so that is always 1 here.
 * @param {string} raw what runner.mjs wrote
 * @param {{ steps: any[], times: StepTime[], secrets: Record<string, string>, github: Record<string, string>, inputs?: Record<string, string> }} job steps:
 *   of deploy.yml; times: of the steps that ran, in their order
 */
export function githubLog(raw, { steps, times, secrets, github, inputs = {} }) {
  const hidden = Object.values(secrets).flatMap((value) => value.split("\n")).filter((line) => line.trim() !== "").sort((a, b) => b.length - a.length);
  const mask = (/** @type {string} */ line) => hidden.reduce((text, value) => text.replaceAll(value, "***"), line);
  const fill = (/** @type {unknown} */ value) =>
    String(value).replace(/\$\{\{\s*(\w+)\.([\w.-]+)\s*\}\}/g, (_, area, name) => ({ secrets, github, inputs })[area]?.[name] ?? "");
  const nameOf = (/** @type {any} */ step) => fill(step.name ?? `Run ${String(step.uses).split("@")[0]}`);
  const start = times[0]?.startedAt ?? Date.now();
  /** @type {string[]} */
  const log = [];
  const write = (/** @type {string[]} */ lines, /** @type {number} */ from, /** @type {number} */ to) => {
    for (const [i, line] of lines.entries()) {
      const at = new Date(from + ((to - from) * i) / lines.length).toISOString();
      log.push(`${at.replace("Z", "0001Z")} ${mask(line)}`);
    }
  };
  write(["Current runner version: '2.330.0'", "##[group]Operating System", "Ubuntu", "24.04.3", "LTS", "##[endgroup]", "Complete job name: deploy / Build & deploy"], start, start);

  let ran = 0;
  // The marks of the build machine; the last line of a program can lack its line break.
  for (const [, title = "", output = "", result] of raw.matchAll(/^### (.+)\n([^]*?)### (ok|failed), \d+ s$/gm)) {
    const step = steps.find((one) => nameOf(one) === title) ?? refuse(`the build machine ran a step that is not in deploy.yml: ${title}`);
    const { startedAt, endedAt } = times[ran++] ?? { startedAt: start, endedAt: start };
    const script = step.run === undefined ? [] : String(step.run).trimEnd().split("\n");
    const settings = (/** @type {string} */ what, /** @type {Record<string, unknown>} */ values = {}) => {
      const lines = Object.entries(values).map(([name, value]) => `  ${name}: ${fill(value)}`);
      return lines.length === 0 ? [] : [what, ...lines];
    };
    write(
      [
        `##[group]Run ${script[0] ?? step.uses}`,
        ...script.map((line) => `\x1b[36;1m${line}\x1b[0m`),
        ...settings("with:", step.with),
        ...(script.length === 0 ? [] : ["shell: /usr/bin/bash -e {0}"]),
        ...settings("env:", step.env),
        "##[endgroup]",
        ...(output === "" ? [] : output.replace(/\n$/, "").split("\n")).map((line) => line.replace(/^::(error|warning|notice)(?: [^:]*)?::/, "##[$1]")),
        ...(result === "failed" ? ["##[error]Process completed with exit code 1."] : []),
      ],
      startedAt,
      endedAt,
    );
  }
  const end = times.at(-1)?.endedAt ?? start;
  write(["Cleaning up orphan processes"], end, end);
  return `\ufeff${log.join("\n")}\n`;
}

/** All files under a folder. @param {string} root @param {string} [dir] @returns {string[]} relative paths */
function filesIn(root, dir = "") {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const name = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === ".git" ? [] : filesIn(root, name);
    return [name];
  });
}

/**
 * One person on GitHub, with their control socket.
 * @param {string} folder @param {string} login @param {number} index 0 for the first; ids are unique on all of GitHub
 * @param {Awaited<ReturnType<typeof createAccount>>[]} others everybody, for a repository they share
 */
async function createAccount(folder, login, index, others) {
  // The key of the App is made when the fixture is loaded, so everybody loads their own copy.
  const { APP_PEM, fakeGithub, fakeInstallation, fakeRepo } = await import(`${FIXTURE}?${index}`);
  const owner = { id: 9001 + index, login, type: "User" };
  const github = fakeGithub({ owner });
  github.app.id += index;
  const shared = parseYaml(fs.readFileSync(SHARED_FILE, "utf8"));
  /** The App exists only once its owner has created it. */
  github.app.exists = false;
  github.granted = {};
  /** Every repository of this account; the App sees only the ones it is installed on. @type {import("../../engine/test/fixtures/github.js").FakeRepo[]} */
  const account = [];
  /** Requests the real API would never get from a correct client. @type {string[]} */
  const faults = [];
  /** Everything that must not show up on the server. @type {{ name: string, value: string }[]} */
  const secrets = [];
  /** @type {{ id: number, repo: string, status: string }[]} */
  const queue = [];
  let lastRun = 7000;
  /** What the build machine got and did, by run. @type {Map<number, { secrets: Record<string, string>, times: StepTime[], since: number }>} */
  const work = new Map();
  /** Addresses of logs that were handed out, by signature. @type {Map<string, { address: string, until: number }>} */
  const signed = new Map();

  const secret = (/** @type {string} */ name, /** @type {string} */ value) => {
    // Lines of a key are searched one by one, because a log would hold them that way.
    for (const line of value.split("\n")) {
      if (line.length >= 16 && !line.startsWith("-----") && !secrets.some((known) => known.value === line)) secrets.push({ name, value: line });
    }
  };
  const repoOf = (/** @type {string} */ name) => account.find((repo) => repo.full_name === `${login}/${name}`) ?? refuse(`no repository "${name}"`);
  /** GitHub's times have whole seconds. */
  const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const noteSecrets = () => {
    for (const repo of account) {
      const contents = github.contents(repo.id);
      for (const name of contents.secrets.keys()) {
        if (!name.startsWith("DEPLOY_SSH_KEY")) continue;
        // The first line of every ed25519 key is the same, so it identifies nothing.
        secret(`${name === "DEPLOY_SSH_KEY" ? "SSH key" : name} of ${repo.full_name}`, contents.secret(name)?.split("\n").slice(2).join("\n") ?? "");
      }
    }
    for (const token of github.tokens.keys()) secret("installation token", token);
  };

  /**
   * Start the workflows of the repository that ask for the newest commit of the default branch.
   * @param {import("../../engine/test/fixtures/github.js").FakeRepo} repo @param {string} title @param {string[]} changed files of the push
   * @returns {{ run: number | null, runs: Record<string, number> }} run: the first one; runs: by file name of the workflow
   */
  function trigger(repo, title, changed) {
    const files = github.contents(repo.id).files("main");
    /** @type {Record<string, number>} */
    const runs = {};
    for (const file of Object.keys(files).filter((name) => WORKFLOWS.test(name)).sort()) {
      const { on, jobs } = parseYaml(files[file] ?? "");
      if (!on?.push?.branches?.includes("main")) refuse(`${file} does not run for the main branch`);
      if (!startsFor(on.push.paths, changed)) continue;
      runs[path.basename(file)] = startRun(repo, title, file, Object.values(jobs)[0]);
    }
    return { run: Object.values(runs)[0] ?? null, runs };
  }

  /** @param {import("../../engine/test/fixtures/github.js").FakeRepo} repo @param {string} title @param {string} file of the workflow @param {any} job */
  function startRun(repo, title, file, job) {
    const contents = github.contents(repo.id);
    if (job.uses !== SHARED_WORKFLOW) refuse(`${file} calls ${job.uses}, expected ${SHARED_WORKFLOW}`);
    checkPassedSecrets(job.secrets, shared);
    const inputs = passedInputs(job.with, shared);
    lastRun += 1;
    const sha = contents.refs.get("main") ?? "";
    const at = now();
    const url = `https://github.com/${repo.full_name}/actions/runs/${lastRun}`;
    const run = {
      id: lastRun, run_attempt: 1, head_branch: "main", head_sha: sha, head_commit: { id: sha, message: title, timestamp: at }, event: "push", path: file,
      status: "queued", conclusion: null, run_started_at: at, created_at: at, updated_at: at, html_url: url, head_repository: { id: repo.id }, title, passes: job.secrets, inputs,
    };
    contents.runs.push(run);
    // GitHub counts jobs apart from runs.
    const id = 90_000 + lastRun;
    contents.jobs[run.id] = [
      { id, run_id: run.id, run_attempt: 1, name: "deploy / Build & deploy", html_url: `${url}/job/${id}`, status: "queued", conclusion: null, created_at: at, started_at: at, completed_at: null, steps: [] },
    ];
    queue.push({ id: run.id, repo: repo.full_name, status: "queued" });
    return run.id;
  }

  const runById = (/** @type {number} */ id) => {
    for (const repo of account) {
      const contents = github.contents(repo.id);
      const run = contents.runs.find((item) => item.id === id);
      if (run !== undefined) return { repo, contents, run, job: contents.jobs[id]?.[0] };
    }
    return refuse(`no run ${id}`);
  };

  /** @type {Record<string, (input: any) => unknown>} */
  const ACTIONS = {
    /** The form on github.com/settings/apps/new. Answers the address GitHub sends the browser back to. */
    "create-app"({ action, manifest }) {
      const page = new URL(action);
      const { name, url, redirect_url: redirect, public: isPublic, default_permissions: permissions, ...rest } = JSON.parse(manifest);
      if (page.origin !== "https://github.com" || page.pathname !== "/settings/apps/new") refuse(`unexpected form address: ${page.origin}${page.pathname}`);
      if (typeof name !== "string" || name.length > MAX_APP_NAME) refuse("Name is too long");
      if (!URL.canParse(url) || !URL.canParse(redirect)) refuse("url and redirect_url must be addresses");
      if (isPublic !== false) refuse("the App must not be public");
      if (Object.keys(rest).length > 0) refuse(`unexpected fields in the manifest: ${Object.keys(rest).join(", ")}`);
      Object.assign(github.app, { name, slug: name.toLowerCase().replace(/[^a-z\d]+/g, "-"), exists: true });
      github.granted = { ...permissions };
      const code = github.newCode();
      const state = page.searchParams.get("state") ?? refuse("no state in the form address");
      secret("code from GitHub", code);
      secret("state", state);
      secret("App key", APP_PEM);
      secret("App client secret", "rahasia-klien-contoh");
      const back = new URL(redirect);
      back.search = new URLSearchParams({ code, state }).toString();
      return { location: back.href, code, state, permissions };
    },
    /** The owner installs the App on these repositories, or changes the choice. `shared`: "<login>/<name>" of someone else. */
    install({ repos, shared = [] }) {
      const guests = shared.map((/** @type {string} */ name) => {
        const [from = "", repo = ""] = name.split("/");
        const other = others.find((one) => one.login === from) ?? refuse(`nobody is called "${from}"`);
        const found = other.repoOf(repo);
        github.repos.set(found.id, other.github.contents(found.id));
        return found;
      });
      const installation = fakeInstallation([...repos.map(repoOf), ...guests], { id: 501 + index, account: { id: owner.id, login } });
      github.installations.splice(0, github.installations.length, installation);
      return {};
    },
    /** A new repository with the contents of a folder; without a folder it is empty. */
    repo({ name, folder: source }) {
      const repo = { ...fakeRepo(100 * (index + 1) + account.length, `${login}/${name}`), pushed_at: now() };
      account.push(repo);
      const contents = github.contents(repo.id);
      if (source !== undefined) {
        const files = filesIn(source).map((file) => {
          const full = path.join(source, file);
          const stat = fs.lstatSync(full);
          if (stat.isSymbolicLink()) return [file, { ...contents.blob(fs.readlinkSync(full)), mode: "120000" }];
          return [file, { ...contents.blob(fs.readFileSync(full)), mode: stat.mode & 0o100 ? "100755" : "100644" }];
        });
        contents.push(Object.fromEntries(files));
      }
      return { id: repo.id };
    },
    /** A file on the default branch. */
    file({ repo: name, path: file }) {
      return { content: github.contents(repoOf(name).id).files("main")[file] ?? refuse(`no file ${file} in ${name}`) };
    },
    /** A push to the default branch: file to content, null deletes. */
    push({ repo: name, files, title }) {
      const repo = repoOf(name);
      const sha = github.contents(repo.id).push(files);
      return { ...trigger(repo, title, Object.keys(files)), sha };
    },
    /** The owner deletes the secrets of a repository. GitHub starts its workflow all the same, with empty values. */
    "forget-secrets"({ repo: name }) {
      github.contents(repoOf(name).id).secrets.clear();
      return {};
    },
    /** The green button. Answers the files the pull request added. */
    merge({ repo: name }) {
      const repo = repoOf(name);
      const contents = github.contents(repo.id);
      const open = contents.pulls.filter((pull) => pull.state === "open");
      if (open.length !== 1) refuse(`${open.length} open pull requests in ${name}, expected 1`);
      const [pull] = open;
      const before = contents.files("main");
      const proposed = contents.files(pull.head.ref);
      const changed = Object.keys({ ...before, ...proposed }).filter((file) => before[file] !== proposed[file]);
      contents.merge(pull, now());
      return { changed: changed.sort(), ...trigger(repo, `${pull.title} (#${pull.number})`, changed) };
    },
    state() {
      return {
        faults,
        queue,
        /** Accounts whose repositories were asked for with the credentials of this one. */
        asked: [...new Set(github.requests.flatMap(({ path }) => /^\/repos\/([^/]+)\//.exec(path)?.[1] ?? []))].sort(),
        // Tokens the engine asked for, and the repositories each of them opens (repositoryIds null = all of the installation).
        tokens: [...github.tokens.values()].map(({ installation, repositoryIds, permissions }) => ({
          repositoryIds,
          permissions,
          repos: (github.installations.find(({ id }) => id === installation)?.repos ?? []).filter(({ id }) => repositoryIds?.includes(id) ?? true).map((repo) => repo.full_name),
        })),
        repos: account.map((repo) => {
          const contents = github.contents(repo.id);
          return {
            name: repo.full_name,
            secrets: [...contents.secrets.keys()],
            runs: contents.runs.map(({ id, status }) => ({ id, status })),
          };
        }),
      };
    },
    /** For the search at the end of the test: one line per secret, as e2e-lib.sh add_secret writes them. */
    secrets() {
      noteSecrets();
      return { lines: secrets.map(({ name, value }) => `${name}\t${Buffer.from(value).toString("base64")}`) };
    },

    /** The build machine asks for work; null = nothing waiting. */
    next() {
      const waiting = queue.find((item) => item.status === "queued");
      if (waiting === undefined) return null;
      waiting.status = "taken";
      const { repo, contents, run, job } = runById(waiting.id);
      const at = now();
      Object.assign(run, { status: "in_progress", updated_at: at });
      Object.assign(job, { status: "in_progress", started_at: at });
      const passed = Object.entries(run.passes).flatMap(([name, expression]) => {
        const from = /^\$\{\{ secrets\.(\w+) \}\}$/.exec(String(expression))?.[1] ?? refuse(`secret ${name} is not passed on from the repository`);
        const value = contents.secret(from);
        return value === null ? [] : [[name, value]];
      });
      noteSecrets();
      const secrets = Object.fromEntries(passed);
      work.set(run.id, { secrets, times: [], since: Date.now() });
      const files = [...contents.flat(contents.commits.get(run.head_sha)?.tree ?? "")].map(([file, { mode, sha }]) => ({
        path: file, mode, content: contents.blobs.get(sha)?.toString("base64") ?? "",
      }));
      return { id: run.id, repository: repo.full_name, sha: run.head_sha, title: run.title, files, secrets, inputs: run.inputs };
    },
    /** Told when a step has ended. */
    step({ id, name, conclusion }) {
      const { job } = runById(id);
      const done = work.get(id) ?? refuse(`run ${id} was not handed out`);
      const at = now();
      job.steps.push({ name, status: "completed", conclusion, number: job.steps.length + 1, started_at: job.steps.at(-1)?.completed_at ?? job.started_at, completed_at: at });
      if (conclusion !== "skipped") done.times.push({ name, startedAt: done.since, endedAt: Date.now() });
      done.since = Date.now();
      return {};
    },
    done({ id, conclusion }) {
      const { repo, contents, run, job } = runById(id);
      const file = path.join(folder, `run-${id}.log`);
      const { secrets: values, times } = work.get(id) ?? refuse(`run ${id} was not handed out`);
      if (fs.existsSync(file)) {
        const log = githubLog(fs.readFileSync(file, "utf8"), { steps: shared.jobs.deploy.steps, times, secrets: values, github: { sha: run.head_sha, repository: repo.full_name }, inputs: run.inputs });
        contents.logs.set(job.id, Buffer.from(log));
      }
      const at = now();
      Object.assign(job, { status: "completed", conclusion, completed_at: at });
      Object.assign(run, { status: "completed", conclusion, updated_at: at });
      const item = queue.find((entry) => entry.id === id);
      if (item !== undefined) item.status = "done";
      return {};
    },
  };

  /** An address of the storage of logs → one of this server, for one download. @param {string} address @param {string} origin */
  const sign = (address, origin) => {
    const signature = crypto.randomBytes(24).toString("hex");
    secret("signature for a build log", signature);
    signed.set(signature, { address, until: Date.now() + SIGNED_MS });
    return `${origin}/storage${new URL(address).pathname}?sp=r&sig=${signature}`;
  };
  const signatureOf = (/** @type {string | undefined} */ address) => new URL(address ?? "/", "http://storage").searchParams.get("sig") ?? "";

  /** The storage: whoever has the address can read the log. @param {http.IncomingMessage} request @param {http.ServerResponse} response */
  const answerStorage = async (request, response) => {
    const signature = signatureOf(request.url);
    const found = signed.get(signature);
    const path = new URL(request.url ?? "/", "http://storage").pathname;
    const problem =
      request.headers.authorization !== undefined ? "a token was sent to the storage of logs"
      : found === undefined ? "an address of a log was used twice, or made up"
      : found.until < Date.now() ? "an address of a log was used after a minute"
      : path !== `/storage${new URL(found.address).pathname}` ? "a signature was used for another log"
      : null;
    if (found === undefined || problem !== null) {
      faults.push(`${request.method} /storage: ${problem}`);
      response.writeHead(403).end();
      return;
    }
    if (request.method !== "HEAD") signed.delete(signature);
    const { range } = request.headers;
    const answer = await github.fetch(found.address, { method: request.method, headers: range === undefined ? {} : { range }, redirect: "manual", signal: AbortSignal.timeout(15_000) });
    const body = Buffer.from(await answer.arrayBuffer());
    response.writeHead(answer.status, { "content-length": String(body.length), ...Object.fromEntries(answer.headers), "content-type": "text/plain" });
    response.end(body);
  };

  const answerApi = async (/** @type {http.IncomingMessage} */ request, /** @type {http.ServerResponse} */ response, /** @type {string} */ body) => {
    // The App signs a new token for each request; it is worth as much as the App's key for ten minutes.
    const jwt = /^Bearer (eyJ[\w-]+\.[\w-]+\.[\w-]+)$/i.exec(request.headers.authorization ?? "")?.[1];
    if (jwt !== undefined) secret("App JWT", jwt);
    try {
      const answer = await github.fetch(`https://api.github.com${request.url}`, {
        method: request.method,
        headers: /** @type {Record<string, string>} */ (request.headers),
        ...(body === "" ? {} : { body }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      const headers = Object.fromEntries(answer.headers);
      if (answer.status === 302) headers.location = sign(headers.location ?? "", `http://${request.headers.host}`);
      response.writeHead(answer.status, headers);
      response.end(Buffer.from(await answer.arrayBuffer()));
    } catch (error) {
      faults.push(`${request.method} ${request.url?.split("?")[0]?.replace(/conversions.*|[\w-]{20,}/, "…")}: ${error.message.split("\n")[0]}`);
      response.writeHead(500).end();
    }
  };

  const control = http.createServer(async (request, response) => {
    const body = await text(request);
    const act = ACTIONS[request.url?.slice(1) ?? ""];
    try {
      if (act === undefined) refuse(`unknown action ${request.url}`);
      const result = await act(body.trim() === "" ? {} : JSON.parse(body));
      response.writeHead(200).end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400).end(JSON.stringify({ error: error.message }));
    }
  });
  /** Is this request made with something that this account handed out? */
  const issued = (/** @type {string} */ bearer, /** @type {string} */ code) => {
    if (github.tokens.has(bearer) || github.codes.has(code)) return true;
    const claims = bearer.split(".")[1];
    return claims !== undefined && bearer.startsWith("eyJ") && JSON.parse(Buffer.from(claims, "base64url").toString()).iss === String(github.app.id);
  };
  const hasSigned = (/** @type {string | undefined} */ address) => signed.has(signatureOf(address));
  return { login, github, repoOf, issued, hasSigned, answerApi, answerStorage, control, socket: path.join(folder, "control.sock") };
}

/** The API, for everybody. @param {Awaited<ReturnType<typeof createAccount>>[]} accounts */
const createApi = (accounts) =>
  http.createServer(async (request, response) => {
    if (request.url?.startsWith("/storage/")) {
      await (accounts.find((one) => one.hasSigned(request.url)) ?? accounts[0])?.answerStorage(request, response);
      return;
    }
    const body = await text(request);
    const bearer = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? "";
    const code = /^\/app-manifests\/([^/]+)\//.exec(request.url ?? "")?.[1] ?? "";
    // Credentials that nobody handed out are refused by any of them.
    const account = accounts.find((one) => one.issued(bearer, code)) ?? accounts[0];
    await account?.answerApi(request, response, body);
  });

/**
 * One control request.
 * @param {string} folder @param {string} action @param {string} [input] JSON
 * @returns {Promise<any>}
 */
export function control(folder, action, input = "") {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath: path.join(folder, "control.sock"), path: `/${action}`, method: "POST" }, async (response) => {
      const answer = JSON.parse(await text(response));
      if (response.statusCode === 200) resolve(answer);
      else reject(new Error(`${action}: ${answer.error}`));
    });
    request.on("error", reject);
    request.end(input);
  });
}

if (process.argv[1] === import.meta.filename) {
  const [command = "", ...args] = process.argv.slice(2);
  if (command === "serve") {
    const [port = "", folder = "", ...logins] = args;
    process.umask(0o077);
    /** @type {Awaited<ReturnType<typeof createAccount>>[]} */
    const accounts = [];
    for (const [index, login] of (logins.length === 0 ? [LOGIN] : logins).entries()) {
      const own = logins.length === 0 ? folder : path.join(folder, login);
      fs.mkdirSync(own, { recursive: true });
      accounts.push(await createAccount(own, login, index, accounts));
    }
    createApi(accounts).listen(Number(port), "127.0.0.1");
    for (const { control: actions, socket } of accounts) {
      fs.rmSync(socket, { force: true });
      actions.listen(socket, () => console.log("ready"));
    }
  } else {
    try {
      console.log(JSON.stringify(await control(args[0] ?? "", command, fs.readFileSync(0, "utf8"))));
    } catch (error) {
      console.error(`✗ fake GitHub: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
