// Build machine for release/e2e-github.sh: takes the runs of the fake GitHub (../github.mjs) and executes the steps of
// .github/workflows/deploy.yml, each run in a fresh container of the image in this folder.
//
//   node runner.mjs <control folder> <image> [<docker network>]     until SIGTERM
//
// With the network "container:<name>" the containers also share the process list of that container. A test that runs there
// looks for secrets in the arguments of all processes, and so sees those of the build steps too.
//
// The signal also ends running builds and removes their containers, because those hold a deploy key.
//
// E2E_PARALLEL (default 2) is the number of runs at a time; E2E_BUILD_CPUS limits the processors of each container.
//
// Every `run:` step is the text from deploy.yml, unchanged, in the order and with the conditions written there. The
// `uses:` steps are GitHub actions that only run at GitHub; USES does the same work with the tools of the image and fails
// when the version does not match, or when deploy.yml uses an action that is not listed here. The same goes for keys of
// a step that this runner does not know (checkSteps).
//
// Secrets reach a container only through the environment of the step that names them, never through arguments.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { control, parseYaml } from "../github.mjs";

const WORKFLOW = path.join(import.meta.dirname, "../../../.github/workflows/deploy.yml");
const [folder = "", image = "", network = "host"] = process.argv.slice(2);
const PARALLEL = Number(process.env.E2E_PARALLEL ?? "2");
const LIMITS = process.env.E2E_BUILD_CPUS === undefined ? [] : ["--cpus", process.env.E2E_BUILD_CPUS];
const SHARED = network.startsWith("container:") ? ["--pid", network] : [];
const PREFIX = process.env.E2E_CONTAINER_PREFIX ?? "shiplite-e2e";
const HOME = "/home/runner";
const TEMP = `${HOME}/work/_temp`;
const FILES = { GITHUB_OUTPUT: `${TEMP}/output`, GITHUB_ENV: `${TEMP}/env`, GITHUB_PATH: `${TEMP}/path` };

/** Keys of a step that execute() handles. */
const STEP_KEYS = new Set(["name", "id", "if", "uses", "with", "env", "run"]);
/** Containers of the running builds. @type {Set<string>} */
const containers = new Set();
let stopping = false;

/** @typedef {{ id: number, repository: string, sha: string, title: string, files: { path: string, mode: string, content: string }[], secrets: Record<string, string>, inputs?: Record<string, string> }} Run */
/** @typedef {{ steps: Record<string, { outputs: Record<string, string> }>, secrets: Record<string, string>, github: Record<string, string>, inputs: Record<string, string> }} Context */

/**
 * @param {string[]} args @param {{ input?: string | Buffer, env?: Record<string, string>, log?: (data: Buffer) => void }} [options]
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
function docker(args, { input = "", env = {}, log = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => {
      stdout += data;
      log(data);
    });
    child.stderr.on("data", (data) => {
      stderr += data;
      log(data);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/** The value of `a.b.c`. Only the forms deploy.yml uses; anything else stops the test. @param {string} expression @param {Context} context */
function lookup(expression, { steps, secrets, github, inputs }) {
  const [area = "", ...rest] = expression.split(".");
  if (area === "secrets" && rest.length === 1) return secrets[rest[0] ?? ""] ?? "";
  if (area === "github" && rest.length === 1 && (rest[0] ?? "") in github) return github[rest[0] ?? ""] ?? "";
  if (area === "inputs" && rest.length === 1 && (rest[0] ?? "") in inputs) return inputs[rest[0] ?? ""] ?? "";
  if (area === "steps" && rest.length === 3 && rest[1] === "outputs") return steps[rest[0] ?? ""]?.outputs[rest[2] ?? ""] ?? "";
  throw new Error(`expression in deploy.yml that this runner does not know: ${expression}`);
}

/** @param {unknown} text @param {Context} context */
const fill = (text, context) => String(text).replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_, expression) => lookup(expression, context));

/** @param {string | undefined} condition @param {boolean} failed an earlier step failed @param {Context} context */
function applies(condition, failed, context) {
  if (condition === "always()") return true;
  if (failed) return false;
  if (condition === undefined) return true;
  const name = /^([\w.]+) != ''$/.exec(condition)?.[1];
  if (name === undefined) throw new Error(`condition in deploy.yml that this runner does not know: ${condition}`);
  return lookup(name, context) !== "";
}

/** Shell that fails unless `command` prints a version that starts with $WANTED. @param {string} command */
const expectVersion = (command) => `got="$(${command})"; case "$got." in "$WANTED".*) echo "$got" ;; *) echo "this image has $got, the workflow asks for $WANTED"; exit 1 ;; esac`;

/** What each action does. Input WANTED = the version in its `with`. @type {Record<string, { version?: string, script: string }>} */
const USES = {
  "actions/checkout": {
    // The files are already there; GitHub also leaves a repository with one commit.
    script: 'git init -q -b main . && git add -A -f . && git -c user.name=ci -c user.email=ci@example.com commit -q -m "$COMMIT_TITLE"',
  },
  "actions/setup-node": { version: "node-version", script: expectVersion("node -p process.versions.node") },
  "actions/setup-python": {
    version: "python-version",
    script: `python3 -m venv ${HOME}/python && echo ${HOME}/python/bin >> "$GITHUB_PATH" && ${expectVersion("python3 -c 'import platform; print(platform.python_version())'")}`,
  },
  "actions/setup-go": { version: "go-version", script: expectVersion("go env GOVERSION | sed s/^go//") },
  // Composer checks the lock file against the PHP that runs it, so this has to be the version that was asked for.
  "shivammathur/setup-php": {
    version: "php-version",
    script: `mkdir ${HOME}/php && ln -s "/usr/bin/php$WANTED" ${HOME}/php/php && echo ${HOME}/php >> "$GITHUB_PATH" && ${expectVersion(`${HOME}/php/php -r 'echo PHP_VERSION;'`)} && composer --version`,
  },
};

/** @param {any[]} steps @throws {Error} a step has a key this runner would silently ignore */
export function checkSteps(steps) {
  for (const step of steps) {
    const unknown = Object.keys(step).filter((key) => !STEP_KEYS.has(key));
    if (unknown.length > 0) throw new Error(`step "${step.name ?? step.uses}" in deploy.yml has keys that this runner does not know: ${unknown.join(", ")}`);
  }
}

/** @param {Run} run @param {any[]} steps */
async function execute(run, steps) {
  const name = `${PREFIX}-${run.id}`;
  const workspace = `${HOME}/work/${run.repository.split("/")[1]}`;
  const logFile = path.join(folder, `run-${run.id}.log`);
  const log = (/** @type {Buffer | string} */ data) => {
    try {
      fs.appendFileSync(logFile, data);
    } catch (error) {
      // The test has ended and removed its folder; this run is about to be stopped.
      if (error.code !== "ENOENT") throw error;
    }
  };
  /** @type {Context} */
  const context = { steps: {}, secrets: run.secrets, github: { sha: run.sha, repository: run.repository }, inputs: run.inputs ?? {} };
  /** @type {string[]} */
  const paths = [];
  /** @type {Record<string, string>} */
  const fixed = { GITHUB_SHA: run.sha, GITHUB_REPOSITORY: run.repository, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: TEMP, CI: "true", ...FILES };

  /** @param {string} script @param {Record<string, string>} env */
  const shell = async (script, env) => {
    const all = { ...fixed, ...env };
    const names = Object.keys(all).flatMap((key) => ["-e", key]);
    await docker(["exec", "-i", name, "sh", "-c", `cat > ${TEMP}/step.sh`], { input: script });
    const prefix = paths.length === 0 ? "" : `export PATH="${paths.join(":")}:$PATH"; `;
    // `docker exec -e NAME` takes the value from docker's own environment, so it is in no argument list.
    return docker(["exec", ...names, "-w", workspace, name, "bash", "-c", `${prefix}exec bash -e ${TEMP}/step.sh`], { env: all, log });
  };
  /** Text a step wrote to one of the GITHUB_* files, which is then emptied. @param {string} file */
  const collect = async (file) => (await docker(["exec", name, "sh", "-c", `cat ${file}; : > ${file}`])).stdout.split("\n").filter(Boolean);

  let failed = false;
  try {
    log(`run ${run.id}: ${run.repository} ${run.sha}\n`);
    containers.add(name);
    const started = await docker(["run", "-d", "--name", name, "--network", network, ...SHARED, ...LIMITS, image], { log });
    if (started.code !== 0) throw new Error("the build container does not start");
    await docker(["exec", name, "mkdir", "-p", workspace, TEMP]);
    await docker(["exec", name, "touch", ...Object.values(FILES)]);
    const unpack = 'import base64, json, os, sys\nfor f in json.load(sys.stdin):\n  p = f["path"]; d = os.path.dirname(p); d and os.makedirs(d, exist_ok=True)\n  b = base64.b64decode(f["content"])\n  if f["mode"] == "120000": os.symlink(b.decode(), p)\n  else:\n    open(p, "wb").write(b); os.chmod(p, 0o755 if f["mode"] == "100755" else 0o644)\n';
    const { code } = await docker(["exec", "-i", "-w", workspace, name, "python3", "-c", unpack], { input: JSON.stringify(run.files), log });
    if (code !== 0) throw new Error("the files of the repository cannot be written");

    for (const step of steps) {
      if (stopping) throw new Error("the build machine was stopped");
      const title = fill(step.name ?? `Run ${String(step.uses).split("@")[0]}`, context);
      if (!applies(step.if, failed, context)) {
        await control(folder, "step", JSON.stringify({ id: run.id, name: title, conclusion: "skipped" }));
        continue;
      }
      let script = step.run;
      /** @type {Record<string, string>} */
      const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([key, value]) => [key, fill(value, context)]));
      if (step.uses !== undefined) {
        const action = USES[String(step.uses).split("@")[0] ?? ""];
        if (action === undefined) throw new Error(`deploy.yml uses an action that this runner does not know: ${step.uses}`);
        script = action.script;
        env.COMMIT_TITLE = run.title;
        if (action.version !== undefined) env.WANTED = fill(step.with[action.version], context);
      }
      const started = Date.now();
      log(`\n### ${title}\n`);
      let { code, stderr } = await shell(script, env);
      // A race in npm on a busy machine: it starts a program (esbuild) that another process of npm still holds open. It says
      // nothing about the app, so this one error gets a second chance.
      if (code !== 0 && /\bETXTBSY\b/.test(stderr)) {
        log("### again, after ETXTBSY\n");
        ({ code } = await shell(script, env));
      }
      const ok = code === 0;
      log(`### ${ok ? "ok" : "failed"}, ${Math.round((Date.now() - started) / 1000)} s\n`);
      if (step.id !== undefined) {
        const lines = await collect(FILES.GITHUB_OUTPUT);
        context.steps[step.id] = { outputs: Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])) };
      }
      paths.unshift(...(await collect(FILES.GITHUB_PATH)));
      failed ||= !ok;
      await control(folder, "step", JSON.stringify({ id: run.id, name: title, conclusion: ok ? "success" : "failure" }));
    }
  } catch (error) {
    failed = true;
    log(`\n✗ ${error.message}\n`);
  } finally {
    await docker(["rm", "-f", name]);
    containers.delete(name);
    // The fake GitHub is gone when the test has stopped early.
    await control(folder, "done", JSON.stringify({ id: run.id, conclusion: failed ? "failure" : "success" })).catch(() => {});
    console.log(`${failed ? "✗" : "✓"} run ${run.id} ${run.repository}`);
  }
}

async function main() {
  const { jobs } = parseYaml(fs.readFileSync(WORKFLOW, "utf8"));
  const steps = jobs.deploy.steps;
  checkSteps(steps);
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      stopping = true;
      // Ends the step that is running there; execute() then removes the container, also one that is just being created.
      for (const name of containers) docker(["rm", "-f", name]);
    });
  }
  /** @type {Set<Promise<void>>} */
  const active = new Set();
  console.log("ready");
  while (!stopping) {
    const run = active.size < PARALLEL ? await control(folder, "next").catch(() => null) : null;
    if (run === null) {
      await Promise.race([new Promise((resolve) => setTimeout(resolve, 500)), ...active]);
      continue;
    }
    const work = execute(run, steps).finally(() => active.delete(work));
    active.add(work);
  }
  await Promise.all(active);
}

if (process.argv[1] === import.meta.filename) await main();
