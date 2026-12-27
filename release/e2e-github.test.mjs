// Parts of the GitHub end-to-end test that work without a server: the checks of the fake GitHub, the build machine
// (with a fake docker), and the redaction of its output. The test itself is e2e-github.sh.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { appWorkflow } from "../engine/lib/repo-files.js";
import { checkPassedSecrets, parseYaml, passedInputs, startsFor, WORKFLOWS } from "./e2e/github.mjs";
import { pageProblem } from "./e2e/page.mjs";
import { checkSteps } from "./e2e/runner/runner.mjs";

const HERE = import.meta.dirname;
const read = (/** @type {string} */ file) => fs.readFileSync(path.join(HERE, "..", file), "utf8");
const SHARED = parseYaml(read(".github/workflows/deploy.yml"));
const CALLER = parseYaml(read("engine/templates/caller-workflow.yml")).jobs.deploy.secrets;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-github-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** @param {() => boolean} condition @param {string} what */
async function until(condition, what) {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`not within 10 seconds: ${what}`);
}

describe("fake GitHub: secrets of the caller workflow", () => {
  it("accepts the engine's template and leaves out only what is optional", () => {
    checkPassedSecrets(CALLER, SHARED);
    const { DEPLOY_PORT: _port, ...required } = CALLER;
    checkPassedSecrets(required, SHARED);
  });

  it("refuses a missing required secret, an unknown one, and anything that is not a list", () => {
    const { DEPLOY_HOST: _host, ...missing } = CALLER;
    assert.throws(() => checkPassedSecrets(missing, SHARED), /DEPLOY_HOST is required/);
    assert.throws(() => checkPassedSecrets({ ...CALLER, DEPLOY_KEY: "x" }, SHARED), /DEPLOY_KEY is not defined/);
    assert.throws(() => checkPassedSecrets(undefined, SHARED), /DEPLOY_SSH_KEY is required/);
    assert.throws(() => checkPassedSecrets("inherit", SHARED), /inherit/);
  });
});

describe("fake GitHub: a workflow per app", () => {
  const { on, jobs } = parseYaml(appWorkflow("main", "shop-web", ["web/", "a+b/[x]/", "package-lock.json"]));

  it("a push starts it only when a file of the app changed", () => {
    const starts = (/** @type {string[]} */ ...files) => startsFor(on.push.paths, files);
    for (const file of ["web/app/page.tsx", "a+b/[x]/y", "package-lock.json", ".shiplite/shop-web.json", ".github/workflows/deploy-shop-web.yml"]) assert.ok(starts("README.md", file), file);
    for (const file of ["api/index.php", "website/x", "web", ".shiplite/shop-api.json"]) assert.ok(!starts(file), file);
    assert.ok(startsFor(undefined, ["README.md"]));
    assert.throws(() => startsFor(["web/*.js"], ["web/a.js"]), /does not know/);
    const own = ["deploy.yml", "deploy-shop-api.yml", "phpunit.yml", "close-pull-request.yml"].filter((file) => WORKFLOWS.test(`.github/workflows/${file}`));
    assert.deepEqual(own, ["deploy.yml", "deploy-shop-api.yml"]);
  });

  it("passes the name of the app and its own key; an unknown input is refused", () => {
    checkPassedSecrets(jobs.deploy.secrets, SHARED);
    assert.deepEqual(passedInputs(jobs.deploy.with, SHARED), { app: "shop-web" });
    assert.deepEqual(passedInputs(undefined, SHARED), { app: "" });
    assert.throws(() => passedInputs({ folder: "web" }, SHARED), /folder is not defined/);
  });
});

describe("build machine", () => {
  it("knows every key in the steps of deploy.yml and stops on another one", () => {
    const { steps } = SHARED.jobs.deploy;
    checkSteps(steps);
    assert.throws(() => checkSteps([...steps, { name: "Extra", run: "true", "continue-on-error": true }]), /Extra.*continue-on-error/);
  });

  it("SIGTERM during a build removes its container, also when the control folder is already gone", async () => {
    const folder = path.join(tmp, "control");
    const bin = path.join(tmp, "bin");
    const calls = path.join(tmp, "calls");
    const removed = path.join(tmp, "removed");
    fs.mkdirSync(folder);
    fs.mkdirSync(bin);
    fs.writeFileSync(calls, "");
    // Like docker: a step of the build ends only when its container is removed.
    fs.writeFileSync(
      path.join(bin, "docker"),
      `#!/bin/sh\necho "$*" >> "${calls}"\ncase "$1 $*" in\n  rm*) touch "${removed}" ;;\n  *"exec bash -e"*) while [ ! -e "${removed}" ]; do sleep 0.05; done; echo gone; exit 137 ;;\nesac\n`,
      { mode: 0o755 },
    );
    let given = false;
    const server = http.createServer((request, response) => {
      const run = { id: 7001, repository: "contoh/app", sha: "a".repeat(40), title: "x", files: [], secrets: {} };
      response.end(JSON.stringify(request.url === "/next" && !given ? run : request.url === "/next" ? null : {}));
      if (request.url === "/next") given = true;
    });
    server.listen(path.join(folder, "control.sock"));
    const runner = spawn(process.execPath, [path.join(HERE, "e2e/runner/runner.mjs"), folder, "image"], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, E2E_CONTAINER_PREFIX: "sl-test" },
    });
    let errors = "";
    runner.stderr.on("data", (data) => (errors += data));
    const ended = once(runner, "exit");
    try {
      await until(() => fs.readFileSync(calls, "utf8").includes("exec bash -e"), "a step is running");
      server.closeAllConnections();
      server.close();
      fs.rmSync(folder, { recursive: true });
      runner.kill("SIGTERM");
      await until(() => runner.exitCode !== null || runner.signalCode !== null, "the build machine ends");
      const [code] = await ended;
      assert.equal(code, 0, errors);
      const lines = fs.readFileSync(calls, "utf8").trim().split("\n");
      assert.ok(lines.includes("rm -f sl-test-7001"), lines.join("\n"));
      assert.equal(lines.filter((line) => line.includes("exec bash -e")).length, 1, "no further step after the signal");
    } finally {
      fs.writeFileSync(removed, "");
      runner.kill("SIGKILL");
      server.close();
    }
  });
});

describe("page.mjs: what a page must be", () => {
  const page = (/** @type {string} */ title, /** @type {string} */ body) =>
    `<!DOCTYPE html>\n<html>\n<head>\n<title>${title}</title>\n</head>\n<body>${body}</body>\n</html>\n`;
  const TEXTS = ["Laracasts", "(PHP v8.3."];
  const GOOD = page("Laravel", "<h2>Laracasts</h2> Laravel v10.50.0 (PHP v8.3.38)");

  it("accepts the page with this title and all of these texts", () => {
    assert.equal(pageProblem(GOOD, "Laravel", TEXTS), null);
  });

  it("names a missing text and another title", () => {
    assert.match(pageProblem(GOOD, "Laravel", [...TEXTS, "(PHP v8.6."]) ?? "", /without "\(PHP v8\.6\."/);
    assert.match(pageProblem(GOOD, "Laravel 10", TEXTS) ?? "", /title is "Laravel"/);
    assert.match(pageProblem("Laracasts (PHP v8.3.", "Laravel", TEXTS) ?? "", /no title/);
  });

  // The pages that were live with status 200 before 0.6.1 looked like this.
  it("refuses an error page of Laravel, whatever else is on it", () => {
    const error = page("Server Error", '<div class="px-4">500</div><div class="ml-4">Server Error</div> Laracasts (PHP v8.3.38)');
    assert.match(pageProblem(error, "Laravel", TEXTS) ?? "", /title is "Server Error"/);
  });

  it("refuses PHP's own error text in a page that is otherwise right, as HTML and as plain text", () => {
    for (const text of [
      "<br />\n<b>Fatal error</b>:  Uncaught RuntimeException: x in /srv/apps/a/current/public/index.php:3\nStack trace:\n#0 {main}\n  thrown in <b>/srv/apps/a/current/public/index.php</b> on line <b>3</b><br />",
      "<br />\n<b>Warning</b>:  Undefined variable $a in <b>/srv/apps/a/current/public/index.php</b> on line <b>7</b><br />",
      "PHP Deprecated:  Implicitly marking parameter $a as nullable is deprecated in /srv/apps/a/current/vendor/a.php on line 20",
      "\nParse error: syntax error, unexpected end of file in index.php on line 9\n",
    ]) {
      assert.match(pageProblem(GOOD.replace("<h2>", `${text}<h2>`), "Laravel", TEXTS) ?? "", /error text of PHP/, text);
    }
  });

  it("does not take ordinary words for an error", () => {
    const text = "<p>Warning: this is a notice about a fatal error on the line below.</p>";
    assert.equal(pageProblem(GOOD.replace("<h2>", `${text}<h2>`), "Laravel", TEXTS), null);
  });

  it("as a program: exit code 1 and the reason", async () => {
    for (const [html, code, says] of /** @type {const} */ ([[GOOD, 0, ""], [page("Server Error", "500"), 1, 'the title is "Server Error"']])) {
      const child = spawn(process.execPath, [path.join(HERE, "e2e/page.mjs"), "Laravel", "Laracasts"]);
      let out = "";
      child.stdout.on("data", (data) => (out += data));
      child.stdin.end(html);
      assert.equal((await once(child, "close"))[0], code);
      assert.ok(out.includes(says), out);
    }
  });
});

describe("secrets.mjs redact", () => {
  it("knows secrets that were added while the text was still being written", async () => {
    const list = path.join(tmp, "secrets.tsv");
    fs.writeFileSync(list, "");
    const redact = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(HERE, "e2e/secrets.mjs"), "redact", list]);
    let out = "";
    redact.stdout.on("data", (data) => (out += data));
    redact.stdin.write("first line\n");
    await new Promise((resolve) => setTimeout(resolve, 500));
    fs.writeFileSync(list, `late\t${Buffer.from("a-late-secret").toString("base64")}\n`);
    redact.stdin.end("token a-late-secret\n");
    await once(redact, "close");
    assert.equal(out, "first line\ntoken <late>\n");
  });
});

it("backup-key.mjs loads the key code of the panel's page", () => {
  const made = spawnSync(process.execPath, [path.join(HERE, "e2e/backup-key.mjs"), "new"], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  assert.deepEqual(Object.keys(JSON.parse(made.stdout)).sort(), ["privateKey", "publicKey"]);
});
