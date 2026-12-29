// @ts-check
// Files, workflow and secret of one app in a repository with several apps.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { callerWorkflow } from "../lib/app-admin.js";
import { appWorkflow, repoFiles } from "../lib/repo-files.js";

const PARSE = "import json, sys, yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())))";
const hasYaml = spawnSync("python3", ["-c", "import yaml"]).status === 0;

/** As a YAML parser reads it. PyYAML follows YAML 1.1, where the key "on" means true. @param {string} text */
function parseYaml(text) {
  const r = spawnSync("python3", ["-c", PARSE], { input: text, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const { true: on, ...rest } = JSON.parse(r.stdout);
  return { on, ...rest };
}

/** The entries of `paths`, as they are written. @param {string} text */
const entries = (text) => [...text.matchAll(/^ {6}- (.*)$/gm)].map(([, entry]) => entry);

const OWN = ["'.shiplite/toko-web.json'", "'.github/workflows/deploy-toko-web.yml'"];

describe("repoFiles", () => {
  it("the only app of a repository keeps the names it has always had", () => {
    assert.deepEqual(repoFiles("toko-web", false), {
      manifest: "deploy.json",
      workflow: ".github/workflows/deploy.yml",
      workflowName: "deploy.yml",
      keySecret: "DEPLOY_SSH_KEY",
    });
  });

  it("an app beside others has its own files and its own key", () => {
    assert.deepEqual(repoFiles("toko-web", true), {
      manifest: ".shiplite/toko-web.json",
      workflow: ".github/workflows/deploy-toko-web.yml",
      workflowName: "deploy-toko-web.yml",
      keySecret: "DEPLOY_SSH_KEY_TOKO_WEB",
    });
  });

  it("refuses a name that is no app name, because it becomes part of a path", () => {
    for (const name of ["../x", "a/b", "Toko", "a", "", "x\ny"]) assert.throws(() => repoFiles(name, true), /nama aplikasi tidak valid/, JSON.stringify(name));
  });
});

describe("appWorkflow", () => {
  it("the whole file for one folder", () => {
    assert.equal(
      appWorkflow("main", "toko-web", ["apps/web"]),
      `name: Deploy toko-web

on:
  push:
    branches: ['main']
    paths:
      - 'apps/web/**'
      - '.shiplite/toko-web.json'
      - '.github/workflows/deploy-toko-web.yml'

jobs:
  deploy:
    uses: dodi345/shiplite/.github/workflows/deploy.yml@v0
    with:
      app: 'toko-web'
    secrets:
      DEPLOY_SSH_KEY: \${{ secrets.DEPLOY_SSH_KEY_TOKO_WEB }}
      DEPLOY_HOST: \${{ secrets.DEPLOY_HOST }}
      DEPLOY_HOST_KEY: \${{ secrets.DEPLOY_HOST_KEY }}
      DEPLOY_PORT: \${{ secrets.DEPLOY_PORT }}
`,
    );
  });

  it("without folders it starts on the same push as the workflow of a single app", () => {
    const trigger = (/** @type {string} */ text) => text.slice(text.indexOf("on:\n"), text.indexOf("jobs:\n"));
    for (const branch of ["main", "rilis/v1*"]) assert.equal(trigger(appWorkflow(branch, "toko-web", [])), trigger(callerWorkflow(branch)));
  });

  it("a name with a dot can be a file or a folder, so both count; a slash at the end says folder", () => {
    assert.deepEqual(entries(appWorkflow("main", "toko-web", ["packages", "package-lock.json", "apps/toko.id/", "packages/"])), [
      "'packages/**'",
      "'package-lock.json'",
      "'package-lock.json/**'",
      "'apps/toko.id/**'",
      ...OWN,
    ]);
  });

  it("names are matched literally and cannot leave their quotes", () => {
    for (const [folder, entry] of [
      ["apps/it's", "'apps/it''s/**'"],
      ["apps/[id]", "'apps/\\[id]/**'"],
      ["!apps/a*b?c+", "'\\!apps/a\\*b\\?c\\+/**'"],
      ["toko baru", "'toko baru/**'"],
      ["{branch}$&{name}", "'{branch}$&{name}/**'"],
    ]) {
      assert.deepEqual(entries(appWorkflow("main", "toko-web", [folder ?? ""])), [entry, ...OWN], folder);
    }
    for (const branch of ["a'], x: ['b", "v[1]", "{name}{folder}$&"]) {
      const line = (/** @type {string} */ text) => /^ {4}branches: .*$/m.exec(text)?.[0];
      assert.equal(line(appWorkflow(branch, "toko-web", ["web"])), line(callerWorkflow(branch)), branch);
    }
  });

  it("refuses what cannot be a folder, a branch or an app", () => {
    for (const folder of ["", "/", ".", "./web", "../x", "a//b", "/web", "a\nb", "${{ github.token }}"]) {
      assert.throws(() => appWorkflow("main", "toko-web", [folder]), /nama folder tidak valid/, JSON.stringify(folder));
    }
    assert.throws(() => appWorkflow("a\nb", "toko-web", []), /nama branch tidak valid/);
    assert.throws(() => appWorkflow("main", "x: y", []), /nama aplikasi tidak valid/);
  });

  it("is valid YAML that says what was meant", { skip: hasYaml ? false : "python3 without PyYAML" }, () => {
    const parsed = parseYaml(appWorkflow("it's [1]", "true", ["apps/it's [id]", "yarn.lock"]));
    assert.equal(parsed.name, "Deploy true");
    assert.deepEqual(parsed.on, {
      push: {
        branches: ["it's \\[1]"],
        paths: ["apps/it's \\[id]/**", "yarn.lock", "yarn.lock/**", ".shiplite/true.json", ".github/workflows/deploy-true.yml"],
      },
    });
    // An app may be called "true"; the input is still text.
    assert.deepEqual(parsed.jobs.deploy.with, { app: "true" });
    assert.equal(parsed.jobs.deploy.secrets.DEPLOY_SSH_KEY, "${{ secrets.DEPLOY_SSH_KEY_TRUE }}");
    assert.deepEqual(parseYaml(appWorkflow("main", "toko-web", [])).on, { push: { branches: ["main"] } });
  });
});
