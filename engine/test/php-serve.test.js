// @ts-check
// The script that keeps PHP-FPM and Caddy together (PHP_SERVE in lib/php.js), run by bash with small stand-ins for both
// programs. The stand-ins write what happens to them in one file, so the order can be checked.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { PHP_SERVE } from "../lib/php.js";
import { realRun } from "../lib/system.js";

const COMMON = `#!${process.execPath}
const fs = require("node:fs");
const event = (text) => fs.appendFileSync(process.env.EVENTS, text + "\\n");
const mode = process.env.MODE;
`;

const FAKE_FPM = `${COMMON}
event("fpm start " + process.argv.slice(2).join(" "));
if (mode === "fpm-fails") process.exit(78);
if (mode === "fpm-worker") {
  const worker = require("node:child_process").spawn("sleep", ["60"], { stdio: "inherit" });
  event("worker pid " + worker.pid);
}
event("fpm pid " + process.pid);
process.on("SIGTERM", () => { event("fpm TERM"); process.exit(0); });
process.on("SIGQUIT", () => { event("fpm QUIT"); process.exit(0); });
setInterval(() => {}, 1000);
if (mode !== "no-socket") {
  setTimeout(() => {
    event("fpm ready");
    require("node:net").createServer().listen(process.env.RUNTIME_DIRECTORY + "/php.sock", () => {
      if (mode === "fpm-dies-at-socket") process.kill(process.pid, "SIGKILL");
    });
  }, 300);
}
`;

// Stopping takes a while, like the requests Caddy still finishes.
const FAKE_CADDY = `${COMMON}
event("caddy start " + process.argv.slice(2).join(" "));
if (mode === "caddy-fails") process.exit(3);
event("caddy data " + process.env.XDG_DATA_HOME + " " + process.env.XDG_CONFIG_HOME);
process.on("SIGTERM", () => { event("caddy TERM"); setTimeout(() => { event("caddy end"); process.exit(0); }, 300); });
setInterval(() => {}, 1000);
event("caddy pid " + process.pid);
`;

/**
 * A program in Perl, because Node resets the signals it inherits: bash starts background programs with SIGQUIT ignored,
 * and that stays so until the program sets a handler of its own.
 * @param {string} name @param {string} body
 */
const perl = (name, body) => `#!/usr/bin/perl
open(my $events, ">>", $ENV{EVENTS}); syswrite($events, "${name} pid $$\n");
sub nap { my $end = time + $_[0]; sleep 1 while time < $end; }
${body}
`;

describe("php-serve", () => {
  /** @type {string} */
  let dir;
  /** @type {string} */
  let events;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "php-serve-"));
    events = path.join(dir, "events");
    fs.writeFileSync(events, "");
    fs.writeFileSync(path.join(dir, "php-fpm"), FAKE_FPM, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "caddy"), FAKE_CADDY, { mode: 0o755 });
    assert.equal(PHP_SERVE.split("/usr/bin/caddy").length, 2, "Caddy is started in one place");
    fs.writeFileSync(path.join(dir, "php-serve"), PHP_SERVE.replace("/usr/bin/caddy", `${dir}/caddy`));
  });

  afterEach(() => {
    for (const match of read().matchAll(/ pid (\d+)$/gm)) {
      try {
        process.kill(Number(match[1]), "SIGKILL");
      } catch {
        // Gone already.
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const read = () => fs.readFileSync(events, "utf8");

  /** @param {string} name of a stand-in */
  const pidOf = (name) => Number(new RegExp(`^${name} pid (\\d+)$`, "m").exec(read())?.[1]);

  /** @param {number} pid */
  function alive(pid) {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  }

  /** @param {() => boolean} condition @param {string} what */
  async function until(condition, what) {
    for (let i = 0; i < 200; i += 1) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`timed out: ${what}\n${read()}`);
  }

  /** @param {string} [mode] behaviour of the stand-ins */
  function start(mode = "") {
    // An empty PATH: the script may not need any other program.
    const child = spawn("/bin/bash", [path.join(dir, "php-serve"), path.join(dir, "php-fpm"), dir], {
      env: { PATH: mode === "fpm-worker" ? process.env.PATH : "", MODE: mode, EVENTS: events, RUNTIME_DIRECTORY: dir },
      stdio: ["ignore", "inherit", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (data) => (stderr += data));
    const limit = setTimeout(() => child.kill("SIGKILL"), 15_000);
    /** @type {Promise<{ code: number | null, stderr: string }>} */
    const ended = new Promise((resolve) => {
      child.on("exit", (code) => {
        clearTimeout(limit);
        setTimeout(() => resolve({ code, stderr }), 50);
      });
    });
    return { child, ended };
  }

  it("starts PHP-FPM, and Caddy once the socket is there", async () => {
    const { child, ended } = start();
    await until(() => pidOf("caddy") > 0, "caddy");
    const lines = read().split("\n").filter((line) => !line.includes(" pid "));
    assert.deepEqual(lines, [
      `fpm start -F -O -c ${dir}/php.ini -y ${dir}/php-fpm.conf`,
      "fpm ready",
      `caddy start run --config ${dir}/web.caddy --adapter caddyfile`,
      `caddy data ${dir} ${dir}`,
      "",
    ]);
    child.kill("SIGTERM");
    await ended;
  });

  for (const [name, label] of [["fpm", "PHP-FPM"], ["caddy", "Caddy"]]) {
    it(`${label} ends: the service ends with an error and stops the other one`, async () => {
      const { ended } = start();
      await until(() => pidOf("caddy") > 0, "caddy");
      process.kill(pidOf(name), "SIGKILL");
      const { code, stderr } = await ended;
      assert.equal(code, 1);
      assert.equal(stderr, `php-serve: ${label} berhenti (kode 137). Layanan dimulai ulang.\n`);
      const other = name === "fpm" ? "caddy" : "fpm";
      await until(() => !alive(pidOf(other)), `${other} has ended`);
    });
  }

  it("the PHP-FPM master dies while its worker lives on: the service still ends", async () => {
    const { ended } = start("fpm-worker");
    await until(() => pidOf("caddy") > 0, "caddy");
    process.kill(pidOf("fpm"), "SIGKILL");
    assert.equal((await ended).code, 1);
    assert.ok(alive(pidOf("worker")), "the worker outlived its master, so only the exit of the service reveals it");
  });

  it("SIGTERM: Caddy finishes first, then PHP-FPM gets SIGQUIT; exit code 0", async () => {
    const { child, ended } = start();
    await until(() => pidOf("caddy") > 0, "caddy");
    child.kill("SIGTERM");
    const { code, stderr } = await ended;
    assert.deepEqual([code, stderr], [0, ""]);
    assert.deepEqual(read().trim().split("\n").slice(-3), ["caddy TERM", "caddy end", "fpm QUIT"]);
  });

  it("SIGTERM before the socket is there: PHP-FPM is stopped, Caddy never starts, exit code 0", async () => {
    const { child, ended } = start("no-socket");
    await until(() => pidOf("fpm") > 0, "fpm");
    await new Promise((resolve) => setTimeout(resolve, 200));
    child.kill("SIGTERM");
    assert.equal((await ended).code, 0);
    assert.match(read(), /^fpm TERM$/m);
    assert.doesNotMatch(read(), /caddy/);
  });

  it("SIGTERM while PHP-FPM still ignores SIGQUIT: it is stopped all the same", async () => {
    fs.writeFileSync(path.join(dir, "php-fpm"), perl("fpm", "nap(2); $SIG{QUIT} = sub { exit 0 }; nap(60);"));
    const { child, ended } = start();
    await until(() => pidOf("fpm") > 0, "fpm");
    child.kill("SIGTERM");
    assert.deepEqual(await ended, { code: 0, stderr: "" });
    assert.ok(!alive(pidOf("fpm")));
  });

  it("a program that misses the first signal gets it again", async () => {
    fs.writeFileSync(path.join(dir, "caddy"), perl("caddy", "BEGIN { $SIG{TERM} = 'IGNORE' } nap(2); $SIG{TERM} = 'DEFAULT'; nap(60);"));
    const { child, ended } = start();
    await until(() => pidOf("caddy") > 0, "caddy");
    child.kill("SIGTERM");
    assert.deepEqual(await ended, { code: 0, stderr: "" });
    assert.ok(!alive(pidOf("caddy")));
    assert.match(read(), /^fpm QUIT$/m);
  });

  it("a program that ignores every signal is killed in the end", async () => {
    fs.writeFileSync(path.join(dir, "php-fpm"), perl("fpm", "BEGIN { $SIG{TERM} = $SIG{QUIT} = 'IGNORE' } nap(60);"));
    const { child, ended } = start();
    await until(() => pidOf("fpm") > 0, "fpm");
    child.kill("SIGTERM");
    assert.deepEqual(await ended, { code: 0, stderr: "" });
    await until(() => !alive(pidOf("fpm")), "fpm has ended");
  });

  it("PHP-FPM dies as soon as its socket is there: the service ends with an error", async () => {
    const { code, stderr } = await start("fpm-dies-at-socket").ended;
    assert.equal(code, 1);
    assert.match(stderr, /^php-serve: PHP-FPM (tidak dapat dimulai|berhenti \(kode 137\))\..*\n$/);
  });

  it("Caddy ends at once: the service ends with an error and stops PHP-FPM", async () => {
    const { code, stderr } = await start("caddy-fails").ended;
    assert.deepEqual([code, stderr], [1, "php-serve: Caddy berhenti (kode 3). Layanan dimulai ulang.\n"]);
    await until(() => !alive(pidOf("fpm")), "fpm has ended");
  });

  it("PHP-FPM fails before its socket is there: exit code 1 without Caddy", async () => {
    const { code, stderr } = await start("fpm-fails").ended;
    assert.equal(code, 1);
    assert.match(stderr, /php-serve: PHP-FPM tidak dapat dimulai/);
    assert.doesNotMatch(read(), /caddy/);
  });

  it("no socket within 5 seconds: exit code 1 without Caddy, and PHP-FPM is stopped", async () => {
    const begin = Date.now();
    const { code, stderr } = await start("no-socket").ended;
    const seconds = (Date.now() - begin) / 1000;
    assert.equal(code, 1);
    assert.match(stderr, /php-serve: PHP-FPM tidak dapat dimulai/);
    assert.ok(seconds > 4 && seconds < 9, `${seconds} s`);
    assert.doesNotMatch(read(), /caddy/);
    await until(() => !alive(pidOf("fpm")), "fpm has ended");
  });

  const hasShellcheck = realRun("shellcheck", ["--version"]).status === 0;
  it("shellcheck has no remarks", { skip: hasShellcheck ? false : "shellcheck is not installed" }, () => {
    const result = realRun("shellcheck", ["-"], { input: PHP_SERVE });
    assert.equal(result.status, 0, result.stdout);
  });
});
