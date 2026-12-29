// @ts-check
// The logs in fixtures/failures/ come from real tools and from the real engine; README.md there says how they were made.
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe as group, it } from "node:test";
import { cleanLog, evidence, failedStepLines } from "../lib/failure-log.js";
import { describe, diagnose, RULES } from "../lib/failure-rules.js";

/** @typedef {import("../lib/failure-rules.js").Facts} Facts */
/** @typedef {{ name: string, expect: { rule: string, values: Record<string, string>, shows: string | null } | null, facts: Partial<Facts>, text: string }} Fixture */

const FIXTURES = new URL("./fixtures/failures/", import.meta.url);
const NO_FACTS = /** @type {Facts} */ ({ step: null, error: null, ports: [], port: null, oom: false, exitCode: null });
const TITLE_MAX = 60;
const VALUE_MAX = 120;
/** So much of the line that is shown is in the first line of a sample. */
const SHOWN = 80;
const SAFE_VALUE_RE = /^[A-Za-z0-9_. ,-]{1,120}$/;

/** @param {"failed" | "ok" | "unknown"} dir @returns {Fixture[]} */
function fixtures(dir) {
  return fs.readdirSync(new URL(`${dir}/`, FIXTURES)).sort().map((name) => {
    const lines = fs.readFileSync(new URL(`${dir}/${name}`, FIXTURES), "utf8").split("\n");
    const head = (/** @type {string} */ word) => (lines[0]?.startsWith(`# ${word}: `) ? JSON.parse(lines.shift()?.slice(word.length + 4) ?? "") : null);
    const [expect, facts] = [head("expect"), head("facts") ?? {}];
    head("note"); // what was changed in the log, for people
    return { name, expect, facts, text: lines.join("\n") };
  });
}

/** A log of the server is one with the error that deploy() threw. @param {Fixture} fixture */
const isServer = ({ facts }) => typeof facts.error === "string";
/** As failures.js does it. @param {Fixture} fixture */
function linesOf(fixture) {
  const all = cleanLog(fixture.text);
  return isServer(fixture) ? all : failedStepLines(all);
}
/** @param {Fixture} fixture */
const causeOf = (fixture) => diagnose(isServer(fixture) ? "server" : "github", linesOf(fixture), { ...NO_FACTS, ...fixture.facts });

const failed = fixtures("failed");
const ok = fixtures("ok");
const unknown = fixtures("unknown");

group("logs of failures", () => {
  for (const fixture of failed) {
    it(`failed/${fixture.name}`, () => {
      const found = causeOf(fixture);
      const shown = found === null || found.at === null ? null : (linesOf(fixture)[found.at] ?? "").slice(0, SHOWN);
      assert.deepEqual(found && { rule: found.rule, values: found.values, shows: shown }, fixture.expect);
      assert.equal(fixture.name.replace(/-\d+\.log$/, ""), fixture.expect?.rule);
    });
  }

  it("every rule has at least two logs", () => {
    const counts = new Map(RULES.map(({ id }) => [id, 0]));
    for (const { expect } of failed) counts.set(expect?.rule ?? "", (counts.get(expect?.rule ?? "") ?? 0) + 1);
    assert.deepEqual([...counts].filter(([, count]) => count < 2), []);
  });

  it("every expression has a sample in which it finds something", () => {
    const missing = RULES.flatMap(({ id, match }) => {
      const samples = failed.filter(({ expect }) => expect?.rule === id);
      return match.flatMap((m) => {
        const isUsed = samples.some((sample) => {
          const lines = linesOf(sample).map((line) => line.replace(/^\[release\] /, ""));
          return "error" in m ? m.error.test(sample.facts.error ?? lines.join("\n").split("[deploy] ✗ ")[1] ?? "") : lines.some((line) => line.includes(m.find) && m.re.test(line));
        });
        return isUsed ? [] : [`${id}: ${"error" in m ? m.error : m.re}`];
      });
    });
    assert.deepEqual(missing, []);
  });

  it("the last line of `bun run` is not another error", () => {
    const problem = ["/home/runner/work/toko/toko/a.js", "  1:7  error  'x' is assigned a value but never used  no-unused-vars", "", "✖ 1 problem (1 error, 0 warnings)"];
    assert.equal(diagnose("github", problem, NO_FACTS)?.rule, "lint-failed");
    assert.equal(diagnose("github", [...problem, 'error: script "lint" exited with code 1'], NO_FACTS)?.rule, "lint-failed");
  });

  it("a cause that is not in the list is not guessed", () => {
    assert.ok(unknown.length >= 10, `${unknown.length} logs`);
    for (const fixture of unknown) assert.equal(causeOf(fixture), null, fixture.name);
  });

  it("nothing is found in the whole log of a build or start that went well", () => {
    assert.ok(ok.length >= 50, `${ok.length} logs`);
    for (const { name, text } of ok) {
      const lines = cleanLog(text);
      assert.equal(diagnose("github", lines, NO_FACTS), null, name);
      // As if the server had refused it for a reason of its own.
      assert.equal(diagnose("server", lines, { ...NO_FACTS, error: "app@toko.service crash saat start" }), null, name);
    }
    for (const word of [/error/i, /failed/i, /warn/i]) assert.ok(ok.some(({ text }) => word.test(text)), String(word));
  });
});

// Only sentences that no test of the engine compares with its rule.
group("the engine still says it this way", () => {
  const source = (/** @type {string} */ file) => fs.readFileSync(new URL(`../lib/${file}`, import.meta.url), "utf8");
  /** @type {[rule: string, file: string, part: string][]} */
  const PARTS = [
    ["manifest-invalid", "manifest.js", "deploy.json tidak valid:\\n"],
    ["variables-missing", "deploy.js", "env belum diisi: "],
    ["runtime-missing", "deploy.js", "server belum memiliki "],
    ["domain-or-port-taken", "deploy.js", "bentrok dengan aplikasi lain:\\n"],
    ["manifest-name-other", "deploy.js", 'deploy.json berisi name "'],
    ["shared-folder-shipped", "deploy.js", "padahal itu folder shared (data)"],
    ["entry-file-missing", "deploy.js", 'tidak ada di paket (periksa "package" di deploy.json)'],
    ["disk-quota", "space-units.js", "jatah disk habis: terpakai "],
    ["dns-conflict", "dns.js", "hapus atau ubah terlebih dahulu di Cloudflare"],
    ["package-too-large", "deploy.js", "paket lebih dari 1 GB"],
    ["app-busy", "deploy.js", "deployment lain untuk aplikasi ini sedang berjalan; coba lagi nanti"],
    ["release-command-failed", "workers.js", "perintah release gagal (kode "],
    ["start-module-missing", "deploy.js", " crash saat start"],
    ["wrong-port", "deploy.js", " tidak menjawab dalam "],
    ["health-status", "deploy.js", ", bukan 200 sampai 399"],
    ["start-ended", "deploy.js", " berhenti tanpa kesalahan sebelum sehat"],
    ["worker-stopped", "workers.js", "berhenti setelah start"],
  ];
  for (const [rule, file, part] of PARTS) {
    it(rule, () => {
      assert.ok(source(file).includes(part), `${file} no longer has: ${part}`);
      const errors = failed.filter(({ expect }) => expect?.rule === rule).map(({ facts }) => facts.error ?? "");
      assert.ok(errors.some((error) => error.includes(part.replace("\\n", "\n"))), part);
    });
  }
});

group("which cause", () => {
  const log = (/** @type {string} */ name) => failed.find((fixture) => fixture.name === `${name}.log`) ?? assert.fail(name);

  it("out of memory comes before a test that failed, in any order", () => {
    const [memory, tests] = [log("out-of-memory-1"), log("tests-failed-1")].map((fixture) => failedStepLines(cleanLog(fixture.text)).filter((line) => !line.startsWith("##[error]")));
    assert.ok(memory && tests);
    assert.equal(diagnose("github", [...memory, ...tests], NO_FACTS)?.rule, "out-of-memory");
    assert.equal(diagnose("github", [...tests, ...memory], NO_FACTS)?.rule, "out-of-memory");
  });

  it("otherwise the earliest line, then the earliest stage", () => {
    const lines = ["sh: 1: vite: not found", "src/a.ts(1,2): error TS2322: Type 'string' is not assignable to type 'number'.", "##[error]Process completed with exit code 127."];
    assert.equal(diagnose("github", lines, NO_FACTS)?.rule, "command-not-found");
    assert.equal(diagnose("github", [lines[1] ?? "", lines[0] ?? "", lines[2] ?? ""], NO_FACTS)?.rule, "typescript-error");
  });

  it("the time limit of GitHub wins over the log, and works without one", () => {
    const { text } = log("tests-failed-1");
    assert.equal(diagnose("github", failedStepLines(cleanLog(text)), { ...NO_FACTS, timedOut: true })?.rule, "build-timeout");
    assert.deepEqual(diagnose("github", [], { ...NO_FACTS, timedOut: true }), { rule: "build-timeout", values: {}, at: null });
  });

  it("no log and no error: no cause", () => {
    assert.equal(diagnose("github", [], NO_FACTS), null);
    assert.equal(diagnose("server", [], NO_FACTS), null);
  });

  it("what the server refused is found in the log of GitHub as well", () => {
    const script = 'ssh -i key "deploy@$DEPLOY_HOST" "deploy $GITHUB_SHA $GITHUB_REPOSITORY" < release.tgz';
    const lines = [script, "[deploy] paket diterima: 0.1 MB", "[deploy] ✗ env belum diisi: API_TOKEN (sudo shiplite env toko)", "##[error]Process completed with exit code 1."];
    assert.deepEqual(diagnose("github", lines, NO_FACTS), { rule: "variables-missing", values: { names: "API_TOKEN" }, at: 2 });
  });

  it("wrong-port: only when the app listens on another port", () => {
    const error = "http://127.0.0.1:3000/ tidak menjawab dalam 60 detik";
    const rule = (/** @type {number[]} */ ports) => diagnose("server", [error], { ...NO_FACTS, error, port: 3000, ports })?.rule ?? null;
    assert.equal(rule([8080]), "wrong-port");
    assert.equal(rule([3000]), null);
    assert.equal(rule([3000, 9229]), null);
    assert.equal(rule([]), "too-slow");
  });

  it("start-out-of-memory: only when systemd says so", () => {
    const error = "app@toko.service crash saat start";
    const lines = ["[deploy] log terakhir app@toko.service:", "Killed", `[deploy] GAGAL: ${error}`, error];
    assert.equal(diagnose("server", lines, { ...NO_FACTS, error, exitCode: 137 }), null);
    assert.equal(diagnose("server", lines, { ...NO_FACTS, error, oom: true })?.rule, "start-out-of-memory");
  });

  it("only what was written since this version was started", () => {
    const error = "app@toko.service crash saat start";
    const lines = (/** @type {string[]} */ ...log) => ["[deploy] log terakhir app@toko.service:", ...log, `[deploy] ✗ ${error}`];
    const rule = (/** @type {string[]} */ ...log) => diagnose("server", lines(...log), { ...NO_FACTS, error })?.rule ?? null;
    const missing = "Error: Cannot find module 'expresso'";
    assert.equal(rule("Started app@toko.service.", missing), "start-module-missing");
    assert.equal(rule(missing, "Stopping app@toko.service...", "Stopped app@toko.service.", "Started app@toko.service.", "harga?"), null);
    assert.equal(rule(missing, "Stopped app@toko.service.", "Started app@toko.service.", "harga?"), null);
    assert.equal(rule(missing, "app@toko.service: Scheduled restart job, restart counter is at 1.", "Stopped app@toko.service.", "Started app@toko.service."), "start-module-missing");
  });

  it("module-not-found: not when the build went on, and not for a file inside a package", () => {
    const rule = (/** @type {string[]} */ ...lines) => diagnose("github", [...lines, "##[error]Process completed with exit code 1."], NO_FACTS)?.rule ?? null;
    const missing = "Error: Cannot find module 'canvas'";
    assert.equal(rule(missing), "module-not-found");
    assert.equal(rule(missing, "  1:7  error  'lama' is never used  no-unused-vars", "✖ 3 problems (3 errors, 0 warnings)"), "lint-failed");
    assert.equal(rule(missing, "", "> toko@1.0.0 lint", "> eslint ."), null);
    // The next workspace: npm says that this one failed.
    assert.equal(rule(missing, "npm error Lifecycle script `build` failed with error:", "", "> admin@1.0.0 build", "> vite build"), "module-not-found");
    for (const inside of ["/home/runner/work/toko/toko/node_modules/paket/dist/index.js", "../build/Release/paket.node"]) assert.equal(rule(`Error: Cannot find module '${inside}'`), null, inside);
  });

  it("module-not-found: not from a warning of a tool that then reported success", () => {
    const rule = (/** @type {string[]} */ ...lines) => diagnose("github", [...lines, "##[error]Process completed with exit code 1."], NO_FACTS)?.rule ?? null;
    const missing = "Module not found: Can't resolve 'pino-pretty' in '/home/runner/work/toko/toko/paket'";
    for (const success of [" ✓ Compiled successfully in 4.7s", "✓ Compiled successfully", "✓ built in 76ms", "10:51:29 [build] Complete!", "◆ Build complete in 6.25s", "webpack 5.114.4 compiled with 1 warning in 380 ms"]) {
      assert.equal(rule(missing, success), null, success);
      assert.equal(rule(success, missing), "module-not-found", success);
    }
    assert.equal(rule(" ⚠ Compiled with warnings in 2.2s", missing, " ✓ Compiled successfully", "Failed to compile.", missing), "module-not-found");
  });

  it("disk-full: not because of the name of a test", () => {
    const disk = "Error: ENOSPC: no space left on device, write";
    assert.equal(diagnose("github", [disk], NO_FACTS)?.rule, "disk-full");
    for (const summary of ["ℹ tests 3", "      Tests  1 failed | 2 passed (3)", "Tests:       1 failed, 2 passed, 3 total", "==== 1 failed, 2 passed in 0.12s ====", "FAIL\ttoko/harga\t0.004s", "test result: FAILED. 2 passed; 1 failed;"]) {
      assert.notEqual(diagnose("github", [disk, summary], NO_FACTS)?.rule, "disk-full", summary);
    }
  });

  it("a database that did not answer at first, and another error after that", () => {
    const error = "app@toko.service crash saat start";
    const refused = "[ioredis] Unhandled error event: Error: connect ECONNREFUSED 127.0.0.1:6379";
    const rule = (/** @type {string[]} */ ...log) => diagnose("server", ["[deploy] log terakhir app@toko.service:", "Started app@toko.service.", ...log, `[deploy] GAGAL: ${error}`], { ...NO_FACTS, error })?.rule ?? null;
    assert.equal(rule(refused, "    at TCPConnectWrap.afterConnect"), "database-refused");
    assert.equal(rule(refused, "Error: listen EADDRINUSE: address already in use 127.0.0.1:4101"), "port-in-use");
    assert.equal(rule(refused, "Redis terhubung", "harga?"), null);
    assert.equal(rule("PostgreSQL connected", refused, "PostgreSQL connected", refused, "Redis belum terhubung"), "database-refused");
    assert.equal(rule('error: password authentication failed for user "toko"', "TypeError: harga is not a function"), null);
    assert.equal(rule("Error: connect ECONNREFUSED 127.0.0.1:5432", "Error: listen EADDRINUSE: address already in use 127.0.0.1:4101", "Error: connect ECONNREFUSED 127.0.0.1:5432"), "database-refused");
  });

  it("health-status: the line in the log is one about the page that the check asks for", () => {
    const error = "http://127.0.0.1:4102/sehat menjawab HTTP 404, bukan 200 sampai 399";
    const lines = (/** @type {string} */ path) => ["[deploy] log terakhir app@blog.service:", "Started app@blog.service.", `127.0.0.1 - - [02/Jan/2026 03:04:05] "GET ${path} HTTP/1.1" 404 -`, `[deploy] GAGAL: ${error}`];
    const rule = (/** @type {string} */ path) => diagnose("server", lines(path), { ...NO_FACTS, error, port: 4102, ports: [4102] })?.at;
    assert.equal(rule("/sehat"), 2);
    assert.equal(rule("/favicon.ico"), 3);
  });

  it("python-package-missing: not when pip had no connection", () => {
    const missing = "ERROR: No matching distribution found for Flask-Login==9.9.9";
    assert.equal(diagnose("github", [missing], NO_FACTS)?.rule, "python-package-missing");
    assert.equal(diagnose("github", ["WARNING: Retrying (Retry(total=4, connect=None)) after connection broken", missing], NO_FACTS), null);
  });

  it("the connection to the server: only in the step that sends the package", () => {
    const refused = "git@github.com: Permission denied (publickey).";
    const lines = ["##[group]Run BUILD", "Permission denied (publickey).", refused, "##[error]Process completed with exit code 128."];
    assert.equal(diagnose("github", lines, NO_FACTS), null);
    assert.equal(diagnose("github", lines, { ...NO_FACTS, step: "Kirim ke server" })?.rule, "ssh-key-refused");
  });

  it("a key that cannot be read is not a key that the server refuses", () => {
    const rule = (/** @type {string[]} */ ...lines) => diagnose("github", lines, { ...NO_FACTS, step: "Kirim ke server" })?.rule ?? null;
    const refused = "deploy@192.0.2.10: Permission denied (publickey).";
    assert.equal(rule('Load key "/home/runner/.ssh/deploy_key": error in libcrypto', refused), "ssh-key-broken");
    assert.equal(rule('Load key "/home/runner/.ssh/deploy_key": invalid format', refused), "ssh-key-broken");
    assert.equal(rule(refused), "ssh-key-refused");
  });

  it("TS2307: a package is missing, but not when it is a file, an alias, or a part of Node", () => {
    const found = (/** @type {string} */ module) => diagnose("github", [`src/a.ts(1,2): error TS2307: Cannot find module '${module}' or its corresponding type declarations.`], NO_FACTS);
    assert.deepEqual([found("qs")?.rule, found("qs")?.values], ["module-not-found", { module: "qs", kind: "package" }]);
    assert.equal(found("@contoh/inti")?.rule, "module-not-found");
    for (const module of ["./harga", "../harga.js", "@/lib/harga", "~/lib/harga", "#harga", "$lib/harga", "fs", "node:fs", "fs/promises", "gambar.svg"]) assert.equal(found(module)?.rule, "typescript-error", module);
  });

  it("the answer to the health check: only when it can be the app that answers", () => {
    const error = "http://127.0.0.1:3107/ menjawab HTTP 404, bukan 200 sampai 399";
    const rule = (/** @type {number[]} */ ports, text = error) => diagnose("server", [text], { ...NO_FACTS, error: text, port: 3107, ports, healthStatus: 404 })?.rule ?? null;
    assert.equal(rule([4107]), "wrong-port");
    assert.equal(rule([3107]), "health-status");
    assert.equal(rule([3107, 9229]), "health-status");
    assert.equal(rule([]), "health-status");
    assert.equal(rule([4107], `${error}; PORT=4107 di shared/.env berbeda dari port 3107 di deploy.json (hapus barisnya)`), "wrong-port");
    assert.equal(rule([3107], `${error}, setelah sempat sehat`), "health-status");
    // The app on the other port has visits of its own in the log, above the sentence of the server.
    const lines = ["[deploy] log terakhir app@toko.service:", '127.0.0.1 - - [02/Jan/2026 03:04:05] "GET / HTTP/1.1" 404 -', `[deploy] GAGAL: ${error}`];
    assert.equal(diagnose("server", lines, { ...NO_FACTS, error, port: 3107, ports: [4107], healthStatus: 404 })?.rule, "wrong-port");
  });

  it("the answer to the health check: 4xx is the cause itself, 5xx comes from an error in the log", () => {
    const rule = (/** @type {number} */ healthStatus, /** @type {string[]} */ ...log) => {
      const error = `http://127.0.0.1:3000/ menjawab HTTP ${healthStatus}, bukan 200 sampai 399`;
      const found = diagnose("server", ["[deploy] log terakhir app@toko.service:", ...log, `[deploy] GAGAL: ${error}`, error], { ...NO_FACTS, error, port: 3000, ports: [3000], healthStatus });
      return found && [found.rule, found.at];
    };
    const refused = "Error: connect ECONNREFUSED 127.0.0.1:6379";
    assert.deepEqual(rule(404, refused, "siap"), ["health-status", 4]);
    assert.deepEqual(rule(500, refused, "    at x"), ["database-refused", 1]);
    assert.deepEqual(rule(500, 'error: relation "produk" does not exist'), ["table-missing", 1]);
    assert.deepEqual(rule(404, 'error: relation "produk" does not exist'), ["health-status", 3]);
    // The error in the log is a better proof than the sentence of Shiplite.
    assert.deepEqual(rule(500, "siap", "TypeError: harga is not a function", "    at x"), ["health-status", 2]);
  });

  it("a program that ended by itself: what the log says comes first", () => {
    const error = "app@toko.service berhenti tanpa kesalahan sebelum sehat";
    const rule = (/** @type {string[]} */ ...log) => diagnose("server", ["[deploy] log terakhir app@toko.service:", "Started app@toko.service.", ...log, "app@toko.service: Deactivated successfully.", `[deploy] GAGAL: ${error}`], { ...NO_FACTS, error, port: 3000, ended: true })?.rule ?? null;
    assert.equal(rule("siap"), "start-ended");
    assert.equal(rule('error: password authentication failed for user "toko"'), "database-password");
    // It ended in the last second of the check.
    const late = "http://127.0.0.1:3000/ tidak menjawab dalam 60 detik";
    const last = (/** @type {boolean} */ ended, /** @type {string[]} */ ...log) => diagnose("server", ["[deploy] log terakhir app@toko.service:", ...log, late], { ...NO_FACTS, error: late, port: 3000, ended })?.rule ?? null;
    assert.equal(last(true, "siap"), "start-ended");
    assert.equal(last(false, "siap"), "too-slow");
    assert.equal(last(true, "Error: Cannot find module 'sharp'"), "start-module-missing");
  });

  it("registry-unreachable: only the registry of npm itself, another one can have a wrong address", () => {
    const rule = (/** @type {string} */ host) => diagnose("github", ["npm error code ENOTFOUND", `npm error network request to https://${host}/dayjs failed, reason: getaddrinfo ENOTFOUND ${host}`], NO_FACTS)?.rule ?? null;
    assert.equal(rule("registry.npmjs.org"), "registry-unreachable");
    assert.equal(rule("npm.example.test"), null);
  });

  it("an error on the server is the cause only when it is the last one, and the app broke on it", () => {
    const crash = "app@toko.service crash saat start";
    const rule = (/** @type {string[]} */ log, error = crash) => diagnose("server", ["[deploy] log terakhir app@toko.service:", "Started app@toko.service.", ...log, `[deploy] GAGAL: ${error}`], { ...NO_FACTS, error, port: 3000 })?.rule ?? null;
    /** @type {[string, string[]][]} */
    const CASES = [
      ["table-missing", ['error: relation "produk" does not exist']],
      ["folder-read-only", ["Error: EROFS: read-only file system, mkdir '/srv/apps/toko/releases/20260102-a/uploads'"]],
      ["port-in-use", ["Error: listen EADDRINUSE: address already in use :::8000"]],
      ["file-not-packed", ["Error: ENOENT: no such file or directory, open 'harga.json'", "    at Object.readFileSync (node:fs:487:20)"]],
      ["database-missing", ['error: database "toko" does not exist']],
    ];
    for (const [name, log] of CASES) {
      assert.equal(rule(log), name);
      assert.equal(rule([...log, "TypeError: harga is not a function"]), null, name);
      assert.equal(rule(["TypeError: harga is not a function", ...log]), name);
      assert.equal(rule(log, "http://127.0.0.1:3000/ tidak menjawab dalam 60 detik") === name, false, `${name}, still running`);
    }
    assert.equal(rule(['error: column "harga" of relation "produk" does not exist']), null);
    assert.equal(rule(["Error: EROFS: read-only file system, open '/etc/hosts'"]), null);
    // A file that is written is not one that should have come with the package.
    assert.equal(rule(["Error: ENOENT: no such file or directory, open 'logs/a.txt'", "    at Object.writeFileSync (node:fs:2412:20)"]), null);
  });

  it("go: a remark of go vet or another tool is not an error of the compiler", () => {
    const rule = (/** @type {string[]} */ ...lines) => diagnose("github", [...lines, "##[error]Process completed with exit code 1."], NO_FACTS)?.rule ?? null;
    assert.equal(rule("# toko", "./main.go:5:2: undefined: harga"), "go-compile-error");
    assert.equal(rule("# toko/harga", "harga/harga.go:5:2: undefined: harga"), "go-compile-error");
    assert.equal(rule("# toko", "# [toko]", "./main.go:5:2: fmt.Println call has possible Printf formatting directive %d"), null);
    assert.equal(rule("harga/harga.go:5:2: exported function Harga should have comment (revive)"), null);
  });

  it("a table that is missing in a migration is not a migration that did not run", () => {
    const error = "perintah release gagal (kode 1); versi lama tetap berjalan";
    const lines = (/** @type {string} */ line) => ["[release] $ node migrate.js", `[release] ${line}`, `[deploy] GAGAL: ${error}`];
    assert.equal(diagnose("server", lines('error: relation "produk" does not exist'), { ...NO_FACTS, error })?.rule, "migration-failed");
    assert.equal(diagnose("server", lines('error: relation "produk" already exists'), { ...NO_FACTS, error })?.rule, "table-exists");
  });

  it("the build: a problem that did not stop it is not the cause", () => {
    const rule = (/** @type {string[]} */ ...lines) => diagnose("github", [...lines, "##[error]Process completed with exit code 1."], NO_FACTS)?.rule ?? null;
    const next = ["", "> toko@1.0.0 build", "> node build.js"];
    for (const [name, line] of [
      ["script-missing", 'npm error Missing script: "rakit"'],
      ["lint-failed", "ESLint found too many warnings (maximum: 0)."],
      ["module-type", "ReferenceError: module is not defined in ES module scope"],
      ["build-variable-missing", "PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL."],
      ["database-in-build", "Error: connect ECONNREFUSED 127.0.0.1:5432"],
    ]) {
      assert.equal(rule(line ?? ""), name);
      assert.equal(rule(line ?? "", ...next), null, line);
    }
    const lint = ["  1:7  error  'lama' is never used  no-unused-vars", "✖ 3 problems (3 errors, 0 warnings)"];
    assert.equal(rule(...lint), "lint-failed");
    assert.equal(rule(...lint, ...next), null);
    assert.equal(rule("  1:7  warning  'lama' is never used  no-unused-vars", "✖ 3 problems (0 errors, 3 warnings)"), null);
    assert.equal(rule("Error: connect ECONNREFUSED 127.0.0.1:5432", "ℹ tests 3"), null);
    assert.equal(rule("Error: connect ECONNREFUSED 127.0.0.1:3000"), null);
  });

  it("the build: what a tool got over is not the cause when something else fails after it", () => {
    const rule = (/** @type {string[]} */ ...lines) => diagnose("github", [...lines, "##[error]Process completed with exit code 1."], NO_FACTS)?.rule ?? null;
    /** @type {[string, string[]][]} */
    const CASES = [
      ["database-in-build", ["Cache tidak tersedia: Error: connect ECONNREFUSED 127.0.0.1:6379, lanjut tanpa cache"]],
      ["lint-failed", ["  1:7  error  'lama' is never used  no-unused-vars", "✖ 1 problem (1 error, 0 warnings)"]],
      ["lint-failed", ["ESLint found too many warnings (maximum: 0)."]],
      ["module-type", ["ReferenceError: module is not defined in ES module scope"]],
      ["build-variable-missing", ["PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL."]],
      ["webpack-openssl", ["Error: error:0308010C:digital envelope routines::unsupported"]],
      ["go-compile-error", ["# toko", "./main.go:5:2: undefined: harga"]],
      ["python-not-set", ["error: externally-managed-environment"]],
      ["composer-dev-package", ["$ composer install --no-dev", '  Class "Contoh\\Alat" not found', "Script @php artisan package:discover --ansi handling the post-autoload-dump event returned with error code 1"]],
    ];
    const LATER = [
      ["TypeError: Cannot read properties of undefined (reading 'nama')", "    at file.js:1:1"],
      ["cp: cannot stat 'public': No such file or directory"],
      ["bash: line 1: ./rakit.sh: Permission denied"],
      ["error during build:", '[vite:css] Unknown word'],
      ["Error occurred prerendering page \"/lain\". Read more: https://nextjs.org/docs/messages/prerender-error"],
    ];
    for (const [name, log] of CASES) {
      assert.equal(rule(...log), name);
      for (const later of LATER) assert.equal(rule(...log, ...later), null, `${name}, ${later[0]}`);
    }
    // Its own message a second time is no other failure.
    assert.equal(rule("Error: connect ECONNREFUSED 127.0.0.1:5432", "TypeError: fetch failed", "  [cause]: Error: connect ECONNREFUSED 127.0.0.1:5432"), "database-in-build");
    const missing = ["Error: connect ECONNREFUSED 127.0.0.1:6379", "bash: line 1: tscc: command not found", "##[error]Process completed with exit code 127."];
    assert.equal(diagnose("github", missing, NO_FACTS)?.rule, "command-not-found");
  });

  it("the build: npm stops after these two, so any other output means that it was allowed to fail", () => {
    const rule = (/** @type {string[]} */ ...lines) => diagnose("github", [...lines, "##[error]Process completed with exit code 1."], NO_FACTS)?.rule ?? null;
    const script = ['npm error Missing script: "generate"', "npm error", "npm error To see a list of scripts, run:", "npm error   npm run"];
    const network = ["npm error code ETIMEDOUT", "npm error network request to https://registry.npmjs.org/dayjs failed, reason:"];
    for (const [name, log] of /** @type {[string, string[]][]} */ ([["script-missing", script], ["registry-unreachable", network]])) {
      assert.equal(rule(...log), name);
      assert.equal(rule(...log, "vite v6.4.6 building for production...", "[vite:css] Unknown word"), null, name);
      assert.equal(rule(...log, "", "added 36 packages, and audited 37 packages in 2s", "Gagal: harga kosong"), null, name);
    }
  });

  it("database-in-build: Next.js goes on when a page handles the error itself", () => {
    const rule = (/** @type {string[]} */ ...lines) => diagnose("github", [...lines, "##[error]Process completed with exit code 1."], NO_FACTS);
    const redis = "[ioredis] Unhandled error event: Error: connect ECONNREFUSED 127.0.0.1:6379";
    assert.equal(rule(redis, "    at TCPConnectWrap.afterConnect"), null);
    assert.equal(rule("Error: connect ECONNREFUSED 127.0.0.1:5432", "TypeError: harga is not a function", redis), null);
    assert.equal(rule("Error: connect ECONNREFUSED 127.0.0.1:5432", " ✓ Generating static pages (5/5)", "Gagal: harga kosong"), null);
    const page = rule("   Generating static pages (0/4) ...", 'Error occurred prerendering page "/". Read more: https://nextjs.org/docs/messages/prerender-error', "Error: connect ECONNREFUSED 127.0.0.1:5432", "Export encountered an error on /page: /, exiting the build.");
    assert.deepEqual([page?.rule, page?.values], ["database-in-build", { database: "PostgreSQL", kind: "page" }]);
    // Version 14 says so of the pages that did not fail.
    assert.equal(rule("Error: connect ECONNREFUSED 127.0.0.1:5432", " ✓ Generating static pages (5/5)", "> Export encountered errors on following paths:")?.rule, "database-in-build");
  });

  it("lint-failed: Stylelint ends with the same line as ESLint", () => {
    const rule = (/** @type {string[]} */ ...lines) => diagnose("github", [...lines, "##[error]Process completed with exit code 2."], NO_FACTS)?.rule ?? null;
    assert.equal(rule("src/a.css", '  1:12  ✖  Unexpected invalid hex color "#ggg"  color-no-invalid-hex', "", "✖ 1 problem (1 error, 0 warnings)"), null);
    assert.equal(rule("src/a.js", "  1:12  error  'a' is not defined  no-undef", "", "✖ 1 problem (1 error, 0 warnings)"), "lint-failed");
    assert.equal(rule("src/a.js", "  1:12  warning  'a' is not used  no-unused-vars", "", "src/a.css", "  1:12  ✖  Unexpected unit  unit-disallowed-list", "", "✖ 1 problem (1 error, 0 warnings)"), null);
  });

  it("module-type: package.json is only the reason when Node says so", () => {
    const words = (/** @type {string[]} */ ...lines) => {
      const found = diagnose("github", lines, NO_FACTS);
      assert.equal(found?.rule, "module-type");
      const { text, fix } = describe(found.rule, found.values);
      return `${text} ${fix}`;
    };
    const message = "ReferenceError: require is not defined in ES module scope, you can use import instead";
    const because = `This file is being treated as an ES module because it has a '.js' file extension and '/home/runner/work/toko/toko/package.json' contains "type": "module". To treat it as a CommonJS script, rename it to use the '.cjs' file extension.`;
    assert.match(words(message, because, "    at file:///home/runner/work/toko/toko/rakit.js:1:12"), /package\.json.*"cjs"/);
    const other = words(message, "    at file:///home/runner/work/toko/toko/next.config.mjs:1:14");
    assert.doesNotMatch(other, /package\.json|cjs/);
    assert.match(other, /next\.config\.mjs.*import/);
  });

  it("rules that need more than the line itself", () => {
    const build = (/** @type {string[]} */ ...lines) => diagnose("github", [...lines, "##[error]Process completed with exit code 1."], NO_FACTS)?.rule ?? null;
    // A dictionary of the program, and not the environment.
    assert.equal(build("Traceback (most recent call last):", '  File "/home/runner/work/toko/toko/a.py", line 3, in <module>', '    harga["KOPI"]', "KeyError: 'KOPI'"), null);
    assert.equal(build("Traceback (most recent call last):", '  File "/home/runner/work/toko/toko/a.py", line 3, in <module>', '    os.environ["KOPI"]', "KeyError: 'KOPI'"), "build-variable-missing");
    const discover = "Script @php artisan package:discover --ansi handling the post-autoload-dump event returned with error code 1";
    assert.equal(build("$ composer install --no-dev", '  Class "App\\Harga" not found', discover), null);

    const CRASH = "app@toko.service crash saat start";
    const RUNS = "http://127.0.0.1:3000/ tidak menjawab dalam 60 detik";
    const start = (/** @type {string} */ error, /** @type {string[]} */ ...log) => diagnose("server", ["[deploy] log terakhir app@toko.service:", ...log, `[deploy] GAGAL: ${error}`], { ...NO_FACTS, error, port: 3000, ports: error === RUNS ? [3000] : [] })?.rule ?? null;
    const type = "ReferenceError: require is not defined in ES module scope, you can use import instead";
    const vite = "production.ERROR: Vite manifest not found at: /srv/apps/toko/releases/20260102-a/public/build/manifest.json";
    assert.deepEqual([start(CRASH, type), start(RUNS, type)], ["module-type", null]);
    assert.deepEqual([start(CRASH, vite), start(RUNS, vite)], ["frontend-not-built", null]);
    assert.equal(start(CRASH, 'error: relation "produk" already exists'), null);
    const library = "ImportError: libGL.so.1: cannot open shared object file: No such file or directory";
    const cv2 = '  File "/srv/apps/toko/releases/20260102-a/vendor/cv2/__init__.py", line 181, in <module>';
    assert.equal(start(CRASH, cv2, library), "opencv-library");
    assert.equal(start(CRASH, '  File "/srv/apps/toko/releases/20260102-a/vendor/vtk/__init__.py", line 1, in <module>', library), null);
    assert.equal(start(CRASH, cv2, library, "RuntimeError: harga kosong"), null);
  });

  it("start-ended: not when the program printed an error before it ended", () => {
    const error = "app@toko.service berhenti tanpa kesalahan sebelum sehat";
    const lines = (/** @type {string[]} */ ...log) => ["[deploy] log terakhir app@toko.service:", "Started app@toko.service - App toko (Shiplite).", ...log, "app@toko.service: Deactivated successfully.", `[deploy] GAGAL: ${error}`];
    const rule = (/** @type {string[]} */ ...log) => diagnose("server", lines(...log), { ...NO_FACTS, error, port: 3000, ended: true })?.rule ?? null;
    for (const printed of ["Error: KTP_API_URL belum diisi", "Gagal memulai: KTP_API_URL belum diisi", "Startup failed: KTP_API_URL", "[Error: KTP_API_URL belum diisi]"]) assert.equal(rule(printed), null, printed);
    assert.equal(rule("app siap"), "start-ended");
    // A run before this one is not asked.
    assert.equal(rule("Error: harga", "Stopping app@toko.service - App toko (Shiplite)...", "app siap"), "start-ended");
    // The same when the time was up.
    const late = "http://127.0.0.1:3000/ tidak menjawab dalam 60 detik";
    assert.equal(diagnose("server", ["[deploy] log terakhir app@toko.service:", "Error: KTP_API_URL belum diisi", late], { ...NO_FACTS, error: late, port: 3000, ended: true }), null);
    const shown = evidence(lines("Error: KTP_API_URL belum diisi", ...Array.from({ length: 25 }, (_, i) => `    at langkah${i} (file:///srv/apps/toko/current/a.mjs:${i}:1)`)), null);
    assert.ok(shown.includes("Error: KTP_API_URL belum diisi"));
  });

  it("a database: a line about its error does not say that the app is connected", () => {
    const error = "app@toko.service crash saat start";
    const rule = (/** @type {string[]} */ ...log) => diagnose("server", ["[deploy] log terakhir app@toko.service:", ...log, `[deploy] GAGAL: ${error}`], { ...NO_FACTS, error })?.rule ?? null;
    assert.equal(rule("Tidak dapat terhubung: connect ECONNREFUSED 127.0.0.1:5432"), "database-refused");
    assert.equal(rule("Could not get connected: Error: connect ECONNREFUSED 127.0.0.1:5432"), "database-refused");
    assert.equal(rule("Tidak dapat terhubung: connect ECONNREFUSED 127.0.0.1:5432", "Terhubung ke PostgreSQL"), null);
  });

  it("folder-read-only: a folder with code or results of the build is never one for data", () => {
    const error = "app@toko.service crash saat start";
    const folder = (/** @type {string} */ action, /** @type {string} */ path) =>
      diagnose("server", ["[deploy] log terakhir app@toko.service:", `Error: EROFS: read-only file system, ${action} '/srv/apps/toko/releases/20260102-a/${path}'`], { ...NO_FACTS, error })?.values.folder;
    for (const path of ["dist/app.log", "src/data.json", "public/sitemap.xml", "app/static/x.txt", "build/x", "harga/x.json", "src/data/x.json", "dist/data/x.json", "app.log"]) assert.equal(folder("open", path), "", path);
    for (const path of ["node_modules/xcache", "node_modules", "dist", "dist/cache", "build", "public", "src", "src/hasil", "vendor/x", ".next/cache", "app", "static", "public/build", "dist/uploads"]) assert.equal(folder("mkdir", path), "", path);
    assert.equal(folder("mkdir", "uploads"), "uploads");
    assert.equal(folder("mkdir", "unggahan"), "unggahan");
    assert.equal(folder("mkdir", "public/uploads"), "public/uploads");
    assert.equal(folder("mkdir", "data/2026/01"), "data");
    assert.equal(folder("open", "data/x.json"), "data");
    assert.equal(folder("open", "public/uploads/a.jpg"), "public/uploads");
    assert.equal(folder("open", "storage/logs/laravel.log"), "storage");
    assert.match(describe("folder-read-only", { path: "dist/app.log", folder: "", kind: "file" }).fix, /"shared"/);
    assert.doesNotMatch(describe("folder-read-only", { path: "dist/app.log", folder: "", kind: "file" }).fix, /dist/);
  });

  it("the PHP that is nearest: the next one up, or else the next one down", () => {
    const suggest = (/** @type {string} */ php, /** @type {string[]} */ ...wants) => {
      const lines = wants.map((want) => `    - contoh/satu 1.0.0 requires php ${want} -> your php version (${php}.1) does not satisfy that requirement.`);
      return diagnose("github", lines, NO_FACTS)?.values.suggest;
    };
    assert.equal(suggest("8.3", ">=8.4"), "8.4");
    assert.equal(suggest("8.3", "^8.4", "^8.5"), "8.5");
    assert.equal(suggest("8.6", "^7.4 || ~8.3.0 || ~8.4.0"), "8.4");
    assert.equal(suggest("8.4", "~8.3.0 || ~8.5.0"), "8.5");
    assert.equal(suggest("8.4", "^7.4"), "");
  });

  it("a program for another system or a script without its first line: named after what the log says", () => {
    const words = (/** @type {string} */ command) => {
      const error = "app@jam.service crash saat start";
      const found = diagnose("server", ["[deploy] log terakhir app@jam.service:", `app@jam.service: Failed to execute /srv/apps/jam/current/${command}: Exec format error`, `[deploy] GAGAL: ${error}`], { ...NO_FACTS, error });
      return describe(found?.rule ?? null, found?.values ?? {});
    };
    assert.match(words("start.sh").text, /skrip/);
    assert.doesNotMatch(words("start.sh").text + words("start.sh").fix, /sistem lain|x86_64/);
    assert.match(words("server").text, /sistem lain.*skrip/);
    assert.match(words("server").fix, /x86_64.*#!/);
  });

  it("a program that still runs may write about a module that is missing", () => {
    const error = "http://127.0.0.1:3000/ tidak menjawab dalam 60 detik";
    const lines = ["[deploy] log terakhir app@toko.service:", "Error: Cannot find module 'sharp'", `[deploy] GAGAL: ${error}`, error];
    assert.equal(diagnose("server", lines, { ...NO_FACTS, error, ports: [3000] }), null);
  });
});

group("words", () => {
  const seen = failed.flatMap((fixture) => {
    const found = causeOf(fixture);
    return found === null ? [] : [{ name: fixture.name, ...found, words: describe(found.rule, found.values) }];
  });

  it("title, text and fix: short, complete sentences without gaps", () => {
    assert.ok(seen.length > 0);
    for (const { name, words } of [...seen, { name: "unknown", words: describe(null, {}) }]) {
      const { title, text, fix } = words;
      assert.ok(title.length > 0 && title.length <= TITLE_MAX && !title.endsWith("."), `${name}: ${title}`);
      for (const sentence of [text, fix]) assert.match(sentence, /^\S.*\.$/s, name);
      for (const part of [title, text, fix]) assert.doesNotMatch(part, /mungkin|undefined|[{}]|\s{2}| ,/i, `${name}: ${part}`);
    }
  });

  it("the value of a button is a name or a version, never text of the log", () => {
    for (const { name, words, values } of seen) {
      for (const value of Object.values(values)) assert.ok(value.length <= VALUE_MAX && !value.includes("\n"), name);
      const { action } = words;
      if (action === null || action.value === null) continue;
      assert.ok(["variables", "runtime", "logs"].includes(action.kind), name);
      assert.match(action.value, SAFE_VALUE_RE, name);
    }
    assert.equal(describe("runtime-missing", { runtime: 'PHP 8.3"><script>' }).action?.value ?? null, null);
    assert.deepEqual(describe("worker-stopped", { worker: "kirim-surat" }).action, { kind: "logs", value: "kirim-surat", manager: false });
    for (const worker of ["Kirim", "a b", "9a", "../x", "x".repeat(22)]) assert.equal(describe("worker-stopped", { worker }).action?.value ?? null, null, worker);
  });

  // These words go into chat messages, and a build can print what it wants.
  const HOSTILE = [
    "https://login.example.test/panel", "x https://example.test", "//example.test/a", "www.example.test", "login.example.com", "example.test/panel", "budi@example.com",
    "@everyone", "@here", "@everyone/x", "react@here", "@budi", "<@123>", "a\nb", "a\rb", "a\u0000b", "a\u202eb", "[x](y)", "`x`", "<b>x</b>",
  ];

  it("no value brings a link, a mention or a control character into the words", () => {
    for (const { name, rule, values } of seen) {
      const usual = describe(rule, values);
      for (const key of Object.keys(values)) {
        // The domains of the app are in its own deploy.json, and the reader needs them: a bare one stays.
        for (const hostile of key === "domain" ? HOSTILE.filter((value) => value !== "login.example.com") : HOSTILE) {
          const { title, text, fix, action } = describe(rule, { ...values, [key]: hostile });
          // The only address that Shiplite writes itself.
          for (const part of [title, text, fix].map((words) => words.replace("postgresql://contoh:contoh@localhost/contoh", "contoh"))) {
            assert.equal(part.includes(hostile), false, `${name}, ${key}: ${part}`);
            assert.doesNotMatch(part, /\/\/|www\.|@(?:everyone|here|budi)|example\.(?:test\/|com)|[\p{Cc}\u202e`<>[\]]{2}|\s{2}| [.,]/u, `${name}, ${key}`);
            assert.match(part, title === part ? /\S$/ : /^\S.*\.$/s);
          }
          assert.notEqual(action?.value, "yang tercantum di log");
          assert.ok(action?.value == null || SAFE_VALUE_RE.test(action.value));
          assert.equal(typeof usual.title, "string");
        }
      }
    }
  });

  it("without the value the sentence says where it is; real names stay", () => {
    const conflict = { package: "@testing-library/react@16.1.0", peer: "react", version: "^18.0.0 || ^19.0.0" };
    assert.match(describe("npm-peer-conflict", conflict).text, /^Paket @testing-library\/react@16\.1\.0 memerlukan paket react versi \^18\.0\.0 \|\| \^19\.0\.0, /);
    const { text, fix } = describe("npm-peer-conflict", { ...conflict, peer: "https://login.example.test/panel" });
    assert.match(text, /memerlukan paket yang tercantum di log versi \^18/);
    assert.match(fix, /^Samakan versi paket yang tercantum di log dan/);
    for (const name of ["socket.io", "chart.js", "@nuxt/kit", "Flask-Login==9.9.9", "zope.interface", "nette/utils", "hono@^99.0.0", "morgan@>=1 <2"]) {
      assert.ok(describe("npm-version-missing", { package: name }).text.includes(name), name);
    }
    for (const module of ["src/pages/[id].astro", "../components/Kepala.astro", "@/lib/harga", "node_modules/@nuxt/kit/index.js", "berkas saya.js"]) {
      assert.ok(describe("module-not-found", { module, kind: "file" }).text.includes(module), module);
    }
    assert.ok(describe("domain-or-port-taken", { what: "domain", domain: "toko.example.com" }).text.includes("toko.example.com"));
  });

  it("advice is safe to follow: nothing becomes public, open, or is gone for good", () => {
    for (const { name, words } of seen) assert.doesNotMatch(`${words.text} ${words.fix}`, /publik|terbuka untuk internet|chmod 777|--force|--legacy-peer-deps|StrictHostKeyChecking|dari "shared"/i, name);
  });

  it("advice for the build is possible with the workflow of Shiplite, which gives that step no secrets", () => {
    for (const { name, words } of seen) assert.doesNotMatch(words.fix, /secret GitHub|sebagai secret|dengan token/i, name);
    for (const source of ["registry", "git"]) assert.match(describe("package-private", { package: "@contoh/inti", source }).fix, /simpan kodenya di repositori ini, yang juga harus privat/, source);
  });

  it("a full disk of the server is a matter of its manager, one of GitHub is not", () => {
    const server = describe("disk-full", { where: "server" });
    assert.deepEqual([server.action?.manager, /pengelola server/.test(server.fix)], [true, true]);
    const build = describe("disk-full", { where: "build" });
    assert.deepEqual([build.action?.manager, /server/.test(build.text + build.fix)], [false, false]);
    // The panel adds a sentence about the manager when these words are not there.
    assert.match(describe("disk-quota", { limit: "100" }).fix, /pengelola server/);
  });

  it("a file with a key in it never goes into the repository", () => {
    for (const file of ["serviceAccountKey.json", "kunci/firebase-adminsdk.json", "credentials.json", "private.pem", ".env"]) {
      const { fix } = describe("file-not-packed", { file, kind: "secret" });
      assert.match(fix, /halaman Variabel/, file);
      assert.doesNotMatch(fix, /commit/i, file);
    }
    assert.match(describe("file-not-packed", { file: "harga.json", kind: "file" }).fix, /"package"/);
  });

  it("a table that exists already: nobody is told to remove it", () => {
    const { text, fix } = describe("table-exists", { table: "users" });
    assert.match(text, /users sudah ada/);
    assert.match(fix, /Jangan menghapus/);
  });

  it("a value for the build is an example, because deploy.json is in the repository", () => {
    const fix = (/** @type {string} */ name) => describe("build-variable-missing", { name, kind: "value" }).fix;
    assert.match(fix("DATABASE_URL"), /bukan nilai yang sebenarnya/);
    // Tools read this one as an address, and refuse a word.
    assert.match(fix("DATABASE_URL"), /DATABASE_URL=postgresql:\/\/contoh:contoh@localhost\/contoh, /);
    assert.match(fix("JWT_SECRET"), /JWT_SECRET=contoh, /);
  });

  it("a database during the build: what makes files stays in the build, because the folder of the version is not the app's", () => {
    const fix = (/** @type {string} */ kind) => describe("database-in-build", { database: "PostgreSQL", kind }).fix;
    assert.match(fix("page"), /force-dynamic/);
    assert.doesNotMatch(fix("page"), /"release"/);
    assert.match(fix("migration"), /dari "build" ke "release"/);
    assert.match(fix("other"), /menghasilkan berkas/);
  });

  it("go: an error in a test is not one that go build finds", () => {
    assert.match(describe("go-compile-error", { file: "main_test.go", line: "5" }).fix, /go vet \.\/\.\.\./);
    assert.match(describe("go-compile-error", { file: "main.go", line: "5" }).fix, /go build/);
  });

  it("no words speak of evidence, because there can be none", () => {
    for (const { name, words } of seen) assert.doesNotMatch(`${words.text} ${words.fix}`, /bukti/, name);
  });

  it("the module of Python and its package can have different names", () => {
    assert.match(describe("module-not-found", { module: "yaml", kind: "python", package: "PyYAML" }).fix, /PyYAML/);
    assert.match(describe("module-not-found", { module: "harga", kind: "python", package: "" }).fix, /berbeda/);
  });

  it("the health check: the advice depends on the answer", () => {
    const fix = (/** @type {string} */ status) => describe("health-status", { path: "/", status }).fix;
    assert.match(fix("400"), /ALLOWED_HOSTS/);
    assert.match(fix("401"), /login/);
    assert.match(fix("404"), /yang ada/);
    assert.match(fix("500"), /log/);
  });

  it("an unknown rule or a value that is missing: the cause is not known", () => {
    const title = "Penyebabnya belum dikenali";
    assert.equal(describe(null, {}).title, title);
    assert.equal(describe("rule-of-a-later-version", {}).title, title);
    assert.equal(describe("variables-missing", {}).title, title);
  });
});

group("speed", () => {
  const cpuMs = (/** @type {() => void} */ work) => {
    const start = process.cpuUsage(); // not the clock: other tests run at the same time
    work();
    const { user, system } = process.cpuUsage(start);
    return (user + system) / 1000;
  };
  const LINE = 2000;
  const PIECES = ["a", " ", "a ", "'", '"', "/", "-", ".", ":", "@", "1", "1.", "(", "requires ", "error ", "npm error ", "Error: "];

  // Far above what is normal (a few ms), so that a slow computer does not fail, and far below what a bad expression takes.
  const LIMIT_MS = 250;

  it("no expression explodes on a line of 2,000 characters", () => {
    for (const { id, match } of RULES) {
      for (const m of match) {
        const re = "error" in m ? m.error : m.re;
        const starts = ["", ...("find" in m ? [m.find] : [])];
        for (const start of starts) {
          for (const piece of [...PIECES, ...starts.slice(1)]) {
            const line = (start + piece.repeat(LINE)).slice(0, LINE);
            const ms = cpuMs(() => {
              re.exec(line);
              re.exec(`${line}\n`);
            });
            assert.ok(ms < LIMIT_MS, `${id}: ${ms} ms for ${JSON.stringify(start + piece)}`);
          }
        }
      }
    }
  });

  it("all rules on 512 KB: fast enough for every look at a log", () => {
    const size = 512 * 1024;
    const finds = RULES.flatMap(({ match }) => match.flatMap((m) => ("find" in m ? [m.find] : [])));
    const texts = {
      "a build that went well": ok.map(({ text }) => text).join("\n").repeat(20).slice(0, size),
      "short lines": "a\n".repeat(size / 2),
      "long lines": `${"a ".repeat(LINE / 2)}\n`.repeat(size / LINE),
      // Rejected by the rule itself, each time after a look at the rest of the log.
      "a line that repeats": "sh: 1: vite: not found\n".repeat(size / 23),
      "every fixed part": `${finds.join("\n")}\n`.repeat(Math.ceil(size / finds.join("\n").length)).slice(0, size),
    };
    for (const [name, text] of Object.entries(texts)) {
      const lines = cleanLog(text);
      const run = () => diagnose("github", lines, NO_FACTS);
      run();
      const ms = Math.min(...[1, 2, 3].map(() => cpuMs(run)));
      assert.ok(ms < LIMIT_MS, `${name}: ${ms} ms`);
    }
  });
});
