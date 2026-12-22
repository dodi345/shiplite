// Parts of the GitHub end-to-end test that work without a server: the checks of the fake GitHub, the build machine
// (with a fake docker), and the redaction of its output. The test itself is e2e-github.sh.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { checkPassedSecrets, parseYaml } from "./e2e/github.mjs";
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
