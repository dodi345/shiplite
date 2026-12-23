// @ts-check
// Perintah sekali jalan sebagai user app: pengamanannya (APP_RUN_SANDBOX) harus sampai ke systemd-run di setiap jalan
// (`shiplite exec`, CLI panel, release). systemd-run di sini palsu dan hanya mencatat argumennya.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { execArgs, main } from "../lib/cli.js";
import { deploy } from "../lib/deploy.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { workerDropIn } from "../lib/workers.js";
import { createTestEnv, fakeSystem, makeArchive, NODE_FILES, nodeManifest } from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {string} */
let log;
const PATH = process.env.PATH;

beforeEach(() => {
  env = createTestEnv();
  const bin = path.join(env.root, "fake-bin");
  log = path.join(env.root, "systemd-run.log");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "systemd-run"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\necho '{"code":"ABCD-2345","expiresMinutes":60}'\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${PATH}`;
});
afterEach(() => {
  process.env.PATH = PATH;
  env.cleanup();
});

/** The disk measurement after a deployment: a command of Shiplite itself, not of the app. @param {string[]} args */
const measures = (args) => args.includes("--unit=shiplite-measure-main");

/** Opsi systemd-run (sebelum "--"). @param {string[]} args */
function assertSandbox(args) {
  const options = args.slice(0, args.indexOf("--"));
  for (const property of ["NoNewPrivileges=yes", "PrivateDevices=yes", "InaccessiblePaths=-/run/user -/run/dbus"]) {
    const at = options.indexOf(property);
    assert.ok(at > 0 && options[at - 1] === "--property", `${property}: ${args.join(" ")}`);
  }
  // One-off commands leave write access to the file permissions.
  assert.ok(!options.some((o) => /^(ProtectSystem|ProtectHome|PrivateTmp)=/.test(o)));
}

/** @param {string[]} args @param {string} name */
function assertIsolated(args, name) {
  const options = args.slice(0, args.indexOf("--"));
  for (const property of ["ProtectProc=invisible", "TemporaryFileSystem=/srv/apps:ro".replace("/srv/apps", env.paths.apps), `BindPaths=${appPaths(env.paths, name).dir}`]) {
    const at = options.indexOf(property);
    assert.ok(at > 0 && options[at - 1] === "--property", `${property}: ${args.join(" ")}`);
  }
}

/** @param {string} name @param {Record<string, unknown>} [overrides] @param {ReturnType<typeof fakeSystem>} [fake] */
async function deployed(name, overrides = {}, fake = fakeSystem()) {
  createAppAccount({ paths: env.paths, sys: fake.sys }, name);
  const archive = makeArchive(env.root, nodeManifest(name, overrides), { ...NODE_FILES, "dist/cli/setup-code.js": "" });
  await deploy({ paths: env.paths, sys: fake.sys, name, sha: "a1b2c3d", archive, stableMs: 0 });
}

describe("perintah sekali jalan sebagai user app", () => {
  it("shiplite exec", async () => {
    await deployed("words");
    // Di proses sendiri: stdio-nya diwariskan.
    const script = `import { main } from ${JSON.stringify(path.resolve(import.meta.dirname, "../lib/cli.js"))};
      import { platformPaths, realSystem } from ${JSON.stringify(path.resolve(import.meta.dirname, "../lib/system.js"))};
      process.exitCode = await main(["exec", "words", "node", "x.js"], { paths: platformPaths(${JSON.stringify(env.root)}), sys: realSystem() });`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const args = fs.readFileSync(log, "utf8").trimEnd().split("\n");
    assertSandbox(args);
    assertIsolated(args, "words");
    assert.equal(args.at(-1), "x.js");
  });

  it("CLI panel (panel-setup-code)", async () => {
    await deployed("panel", { domains: [], port: 4600 });
    fs.mkdirSync(path.dirname(env.paths.panelConfig), { recursive: true });
    const state = { version: 3, ip: null, ipOpen: false, domain: "panel.example.com", access: null, tunnel: false, ipTls: "acme" };
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify(state));
    const fake = fakeSystem();
    assert.equal(await main(["panel-setup-code"], { paths: env.paths, sys: fake.sys, certWaitMs: 0 }), 0, fake.logs.join("\n"));
    const args = fs.readFileSync(log, "utf8").trimEnd().split("\n");
    assert.ok(args.includes("dist/cli/setup-code.js"), args.join(" "));
    assertSandbox(args);
    assertIsolated(args, "panel");
  });

  it("perintah release", async () => {
    /** @type {string[]} */
    let call = [];
    const fake = fakeSystem({
      runHook: (cmd, args) => {
        if (cmd === "systemd-run" && !measures(args)) call = [cmd, ...args];
        return undefined;
      },
    });
    await deployed("words", { release: ["node", "dist/server.js"] }, fake);
    assertSandbox(call.slice(1));
    assertIsolated(call.slice(1), "words");
    assert.ok(call.join(" ").includes(appPaths(env.paths, "words").releases));
  });

  it("release dan exec mendapat PORT; perintah worker tidak", async () => {
    /** @type {string[]} */
    let release = [];
    const fake = fakeSystem({
      runHook: (cmd, args) => {
        if (cmd === "systemd-run" && !measures(args)) release = args;
        return undefined;
      },
    });
    const command = ["node", "dist/server.js"];
    await deployed("words", { release: command, workers: { queue: { start: command } } }, fake);
    assert.ok(release.slice(0, release.indexOf("--")).includes("--setenv=PORT=4300"), release.join(" "));
    const exec = execArgs(env.paths, "words", ["node", "x.js"], false);
    assert.ok(exec.slice(0, exec.indexOf("--")).includes("--setenv=PORT=4300"), exec.join(" "));
    const worker = fs.readFileSync(workerDropIn(env.paths, "words", "queue"), "utf8");
    assert.match(worker, /^ExecStart=/m);
    assert.doesNotMatch(worker, /PORT=/);
  });
});
