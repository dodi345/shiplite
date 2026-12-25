// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { unitsWithOldPhp } from "../lib/php-running.js";
import { appPaths } from "../lib/registry.js";
import { createTestEnv, fakeProcesses, fakeSystem, nodeManifest } from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {ReturnType<typeof fakeProcesses>} */
let processes;
beforeEach(() => {
  env = createTestEnv();
  processes = fakeProcesses(env.root);
});
afterEach(() => env.cleanup());

const FPM = "/usr/sbin/php-fpm8.4";
const REDIS = "/usr/lib/php/20240924/redis.so";

/** @param {string} name @param {string[]} [workers] */
function addApp(name, workers = []) {
  const app = appPaths(env.paths, name);
  fs.mkdirSync(app.dir, { recursive: true });
  fs.writeFileSync(app.registration, JSON.stringify({ name }));
  for (const worker of workers) fs.mkdirSync(path.join(env.paths.systemdDir, `app-worker@${name}:${worker}.service.d`), { recursive: true });
}
const old = () => unitsWithOldPhp({ paths: env.paths, sys: fakeSystem({ runHook: processes.runHook }).sys });

describe("unitsWithOldPhp", () => {
  it("names each service and worker with a replaced program or extension, and no other", () => {
    addApp("blog", ["mail", "queue"]);
    addApp("toko", ["queue"]);
    addApp("api");
    processes.set("app@blog.service", [{ exe: FPM, maps: [REDIS] }, { exe: "/usr/bin/caddy (deleted)" }]);
    processes.set("app-worker@blog:mail.service", [{ exe: "/usr/bin/php8.4", maps: [`${REDIS} (deleted)`] }]);
    processes.set("app-worker@blog:queue.service", [{ exe: "/bin/bash" }, { exe: "/usr/bin/php8.4 (deleted)" }]);
    processes.set("app@toko.service", [{ exe: `${FPM} (deleted)` }]);
    processes.set("app@api.service", [{ exe: "/opt/runtimes/node/24/bin/node (deleted)" }]);
    assert.deepEqual(old(), [
      { app: "blog", unit: "app-worker@blog:mail.service" },
      { app: "blog", unit: "app-worker@blog:queue.service" },
      { app: "toko", unit: "app@toko.service" },
    ]);
  });

  it("other deleted files do not count: shared memory of opcache, libraries, temporary files, FrankenPHP", () => {
    addApp("toko", ["queue"]);
    const maps = [REDIS, "/dev/zero (deleted)", "/usr/lib/x86_64-linux-gnu/libpcre2-8.so.0.11.2 (deleted)", "/tmp/usr/lib/php/x.so (deleted)", "[heap]"];
    processes.set("app@toko.service", [{ exe: FPM, maps }]);
    processes.set("app-worker@toko:queue.service", [{ exe: "/opt/runtimes/php/8.6.0-frankenphp1.14.0/frankenphp (deleted)" }]);
    assert.deepEqual(old(), []);
  });

  it("a service that is stopped and a process that ended meanwhile are skipped", () => {
    addApp("blog");
    addApp("toko");
    processes.set("app@toko.service", [{ exe: `${FPM} (deleted)` }]);
    fs.rmSync(path.join(env.root, "proc"), { recursive: true });
    assert.deepEqual(old(), []);
  });

  it("does not ask for the service of a static site: it has none, and systemd writes a line each time somebody asks", () => {
    addApp("portfolio");
    addApp("toko");
    for (const [name, manifest] of Object.entries({ portfolio: { name: "portfolio", type: "static", domains: ["portfolio.example.com"], package: ["dist"], root: "dist" }, toko: nodeManifest("toko") })) {
      fs.mkdirSync(appPaths(env.paths, name).current, { recursive: true });
      fs.writeFileSync(path.join(appPaths(env.paths, name).current, "deploy.json"), JSON.stringify(manifest));
    }
    const fake = fakeSystem({ runHook: processes.runHook });
    unitsWithOldPhp({ paths: env.paths, sys: fake.sys });
    assert.deepEqual(fake.calls, ["systemctl show -p Id -p ControlGroup app@toko.service"]);
    fs.rmSync(appPaths(env.paths, "toko").dir, { recursive: true });
    const only = fakeSystem();
    assert.deepEqual(unitsWithOldPhp({ paths: env.paths, sys: only.sys }), []);
    assert.deepEqual(only.calls, []);
  });

  it("asks nothing without apps, and says so when systemd gives no answer", () => {
    const fake = fakeSystem();
    assert.deepEqual(unitsWithOldPhp({ paths: env.paths, sys: fake.sys }), []);
    assert.deepEqual(fake.calls, []);
    addApp("toko");
    const { sys } = fakeSystem({ runHook: () => ({ status: 1, stdout: "", stderr: "x" }) });
    assert.throws(() => unitsWithOldPhp({ paths: env.paths, sys }), /^RuntimeError: systemd tidak menjawab$/);
  });
});
