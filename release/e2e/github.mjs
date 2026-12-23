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
// Control actions (see ACTIONS): create-app, install, repo, push, merge, state, secrets. The build machine
// (runner/runner.mjs) uses next, step and done. The socket is only for the user who runs the test: it hands out secrets.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";

const FIXTURE = "../../engine/test/fixtures/github.js";
const LOGIN = "contoh";
const WORKFLOW = ".github/workflows/deploy.yml";
const SHARED_WORKFLOW = "dodi345/shiplite/.github/workflows/deploy.yml@v0";
const SHARED_FILE = path.join(import.meta.dirname, "../../.github/workflows/deploy.yml");
/** GitHub allows 34 characters for the name of an App. */
const MAX_APP_NAME = 34;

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
      const value = github.contents(repo.id).secret("DEPLOY_SSH_KEY");
      // The first line of every ed25519 key is the same, so it identifies nothing.
      if (value !== null) secret(`SSH key of ${repo.full_name}`, value.split("\n").slice(2).join("\n"));
    }
    for (const token of github.tokens.keys()) secret("installation token", token);
  };

  /** Start the workflow for the newest commit of the default branch, if the repository's own workflow asks for it. @param {import("../../engine/test/fixtures/github.js").FakeRepo} repo @param {string} title */
  function trigger(repo, title) {
    const contents = github.contents(repo.id);
    const files = contents.files("main");
    const workflow = files[WORKFLOW];
    if (workflow === undefined) return null;
    const { on, jobs } = parseYaml(workflow);
    if (!on?.push?.branches?.includes("main")) refuse(`${WORKFLOW} does not run for the main branch`);
    const job = Object.values(jobs)[0];
    if (job.uses !== SHARED_WORKFLOW) refuse(`${WORKFLOW} calls ${job.uses}, expected ${SHARED_WORKFLOW}`);
    checkPassedSecrets(job.secrets, shared);
    lastRun += 1;
    const sha = contents.refs.get("main") ?? "";
    const run = {
      id: lastRun, head_branch: "main", head_sha: sha, event: "push", status: "queued", conclusion: null, run_started_at: now(), created_at: now(),
      html_url: `https://github.com/${repo.full_name}/actions/runs/${lastRun}`, head_repository: { id: repo.id }, title, passes: job.secrets,
    };
    contents.runs.push(run);
    contents.jobs[run.id] = [{ name: "deploy / Build & deploy", conclusion: null, steps: [] }];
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
    /** A push to the default branch: file to content, null deletes. */
    push({ repo: name, files, title }) {
      const repo = repoOf(name);
      github.contents(repo.id).push(files);
      return { run: trigger(repo, title) };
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
      return { changed: changed.sort(), run: trigger(repo, `${pull.title} (#${pull.number})`) };
    },
    state() {
      return {
        faults,
        queue,
        /** Accounts whose repositories were asked for with the credentials of this one. */
        asked: [...new Set(github.requests.flatMap(({ path }) => /^\/repos\/([^/]+)\//.exec(path)?.[1] ?? []))].sort(),
        // Tokens the engine asked for: never wider than one repository, except to list repositories.
        tokens: [...github.tokens.values()].map(({ repositoryIds, permissions }) => ({ repositoryIds, permissions })),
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
      const { repo, contents, run } = runById(waiting.id);
      run.status = "in_progress";
      const passed = Object.entries(run.passes).flatMap(([name, expression]) => {
        const from = /^\$\{\{ secrets\.(\w+) \}\}$/.exec(String(expression))?.[1] ?? refuse(`secret ${name} is not passed on from the repository`);
        const value = contents.secret(from);
        return value === null ? [] : [[name, value]];
      });
      noteSecrets();
      const files = [...contents.flat(contents.commits.get(run.head_sha)?.tree ?? "")].map(([file, { mode, sha }]) => ({
        path: file, mode, content: contents.blobs.get(sha)?.toString("base64") ?? "",
      }));
      return { id: run.id, repository: repo.full_name, sha: run.head_sha, title: run.title, files, secrets: Object.fromEntries(passed) };
    },
    step({ id, name, conclusion }) {
      runById(id).job.steps.push({ name, status: "completed", conclusion });
      return {};
    },
    done({ id, conclusion }) {
      const { run, job } = runById(id);
      job.conclusion = conclusion;
      Object.assign(run, { status: "completed", conclusion });
      const item = queue.find((entry) => entry.id === id);
      if (item !== undefined) item.status = "done";
      return {};
    },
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
      response.writeHead(answer.status, Object.fromEntries(answer.headers));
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
  return { login, github, repoOf, issued, answerApi, control, socket: path.join(folder, "control.sock") };
}

/** The API, for everybody. @param {Awaited<ReturnType<typeof createAccount>>[]} accounts */
const createApi = (accounts) =>
  http.createServer(async (request, response) => {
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
