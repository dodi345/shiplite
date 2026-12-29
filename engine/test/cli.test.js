// @ts-check
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { readBackupConfig } from "../lib/backup.js";
import { execArgs, logsArgs, main, USAGE } from "../lib/cli.js";
import { deploy } from "../lib/deploy.js";
import { modeSpaces } from "../lib/dns-modes.js";
import { LEGACY_APP_COMMENT_PREFIX, LEGACY_ORIGIN_COMMENT, readDnsConfig, writeDnsConfig } from "../lib/dns.js";
import { DeployError } from "../lib/errors.js";
import { updateFailures } from "../lib/failures.js";
import { listJobs, readJob, startJob } from "../lib/jobs.js";
import { readPanelState } from "../lib/panel.js";
import { appPaths, isRegistered, listAppNames, movingFrom, readActiveManifest, writeAppOrigin } from "../lib/registry.js";
import { allowedDomains, createSpace, readSpaces, sliceName, spaceOf, spacePaths } from "../lib/spaces.js";
import { updateDatabases } from "../lib/databases.js";
import { platformPaths } from "../lib/system.js";
import {
  BINARY_FILES,
  binaryManifest,
  createTestEnv,
  fakeCloudflare,
  fakeSystem,
  holdLock,
  installPanelBundle,
  makeArchive,
  NODE_FILES,
  nodeManifest,
  PHP_FILES,
  phpManifest,
  PYTHON_FILES,
  pythonManifest,
  exampleZoneRecords,
  fakeApt,
  fakeProcesses,
  installCloudflared,
  TUNNEL_HOST,
  tunnelFetch,
  withStreams,
} from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

/** @param {import("../lib/cli.js").CliContext["edit"]} [edit] @param {string} [answer] @param {import("./helpers.js").FakeOptions} [options] */
function ctx(edit, answer, options) {
  const fake = fakeSystem(options);
  return {
    fake,
    context: { paths: env.paths, sys: fake.sys, ...(edit ? { edit } : {}), ask: async () => answer ?? "" },
  };
}

async function registerAndDeploy() {
  await main(["register", "words"], ctx().context);
  const archive = makeArchive(env.root, nodeManifest("words", { required_env: ["TOKEN"] }), NODE_FILES);
  fs.writeFileSync(appPaths(env.paths, "words").env, "TOKEN=rahasia-sekali\n");
  await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: "abcdef1", archive, stableMs: 0 });
}

describe("app list", () => {
  it("tabel dan JSON (untuk panel monitoring)", async () => {
    await registerAndDeploy();
    await main(["register", "baru"], ctx().context);
    const { fake, context } = ctx();
    assert.equal(await main(["list"], context), 0);
    const table = fake.logs.join("\n");
    assert.match(table, /^APP\s+TIPE\s+STATUS/m);
    assert.match(table, /^baru\s+-\s+belum deploy/m);
    assert.match(table, /^words\s+node\s+active\s+4300\s+abcdef1/m);

    const json = ctx();
    await main(["list", "--json"], json.context);
    const apps = JSON.parse(json.fake.logs.join("\n"));
    assert.deepEqual(
      apps.map((/** @type {{ name: string }} */ a) => a.name),
      ["baru", "words"],
    );
    assert.equal(apps[1].sha, "abcdef1");
  });

  it("names the repository each app is bound to", async () => {
    for (const name of ["words", "baru"]) await main(["register", name], ctx().context);
    writeAppOrigin(env.paths, "words", { repo: { id: 7, fullName: "contoh/words" } });
    const table = ctx();
    await main(["list"], table.context);
    assert.match(table.fake.logs.join("\n"), /REPOSITORI\s+DOMAIN$/m);
    assert.match(table.fake.logs.join("\n"), /^words .*\scontoh\/words\s+-$/m);
    const json = ctx();
    await main(["list", "--json"], json.context);
    assert.deepEqual(JSON.parse(json.fake.logs.join("\n")).map((/** @type {any} */ app) => app.repo), [null, "contoh/words"]);
  });
});

describe("app list tanpa domain", () => {
  it("shiplite list --json untuk app tanpa domain: domains []", async () => {
    await main(["register", "panel"], ctx().context);
    const archive = makeArchive(env.root, nodeManifest("panel", { domains: [], port: 4600 }), NODE_FILES);
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "panel", sha: "abcdef1", archive, stableMs: 0, dns: false });
    const json = ctx();
    await main(["list", "--json"], json.context);
    const apps = JSON.parse(json.fake.logs.join("\n"));
    assert.deepEqual(apps[0].domains, []);
    const table = ctx();
    await main(["list"], table.context);
    assert.match(table.fake.logs.join("\n"), /^panel\s+node\s+active\s+4600.*-$/m);
  });
});

describe("app list untuk panel", () => {
  it("shiplite list --json: panel memakai domain dari panel.json, tanpa domain → []", async () => {
    installPanelBundle(env.paths);
    const deployCtx = { paths: env.paths, sys: fakeSystem().sys, env: {}, detectIp: async () => "203.0.113.10" };
    assert.equal(await main(["panel-deploy", "--ip", "203.0.113.10", "--domain", "panel.example.com"], deployCtx), 0);
    assert.deepEqual(readActiveManifest(env.paths, "panel")?.domains, []);
    const listed = async () => {
      const json = ctx();
      await main(["list", "--json"], json.context);
      return JSON.parse(json.fake.logs.join("\n")).find((/** @type {{ name: string }} */ a) => a.name === "panel");
    };
    assert.deepEqual((await listed()).domains, ["panel.example.com"]);
    assert.equal(await main(["panel-deploy", "--no-domain"], deployCtx), 0);
    assert.deepEqual((await listed()).domains, []);
    // panel.json rusak tidak menggagalkan daftar app
    fs.writeFileSync(env.paths.panelConfig, "{rusak");
    assert.deepEqual((await listed()).domains, []);
  });
});

describe("app env", () => {
  it("--keys hanya menampilkan nama variabel, tidak pernah nilainya", async () => {
    await registerAndDeploy();
    const { fake, context } = ctx();
    await main(["env", "words", "--keys"], context);
    const output = fake.logs.join("\n");
    assert.match(output, /TOKEN/);
    assert.doesNotMatch(output, /rahasia/);
  });

  it("hasil edit valid disimpan (600); tidak valid → .env lama tetap", async () => {
    await registerAndDeploy();
    const file = appPaths(env.paths, "words").env;

    const bad = ctx((draft) => fs.writeFileSync(draft, "TOKEN=baru\nINI SALAH\n"));
    assert.equal(await main(["env", "words"], bad.context), 1);
    assert.equal(fs.readFileSync(file, "utf8"), "TOKEN=rahasia-sekali\n");
    assert.ok(bad.fake.logs.join("\n").includes("TIDAK disimpan"));

    const good = ctx((draft) => fs.writeFileSync(draft, "TOKEN=baru\nURL=https://a.b"));
    assert.equal(await main(["env", "words"], good.context), 0);
    assert.equal(fs.readFileSync(file, "utf8"), "TOKEN=baru\nURL=https://a.b\n");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.match(good.fake.logs.join("\n"), /sudo shiplite restart words/);
    assert.deepEqual(
      fs.readdirSync(appPaths(env.paths, "words").shared).filter((f) => f.startsWith(".env.edit")),
      [],
    );
  });
});

describe("app remove", () => {
  it("konfirmasi salah → tidak ada yang dihapus", async () => {
    await registerAndDeploy();
    const { context } = ctx(undefined, "salah");
    assert.equal(await main(["remove", "words"], context), 1);
    assert.ok(fs.existsSync(appPaths(env.paths, "words").site));
  });

  it("tanpa --purge: config dan key dicabut, data tetap; --purge: semua hilang", async () => {
    await registerAndDeploy();
    const app = appPaths(env.paths, "words");
    const { fake, context } = ctx(undefined, "words");
    assert.equal(await main(["remove", "words"], context), 0);
    assert.equal(fs.existsSync(app.site), false);
    assert.equal(fs.existsSync(app.dropInDir), false);
    assert.equal(fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8"), "");
    assert.ok(fs.existsSync(app.env));
    assert.ok(fake.calls.includes("systemctl disable --now --quiet app@words.service"));

    await main(["register", "words"], ctx().context);
    assert.equal(await main(["remove", "words", "--purge"], ctx(undefined, "words").context), 0);
    assert.equal(fs.existsSync(app.dir), false);
  });
});

describe("remove dan env-set memakai kunci app", () => {
  it("remove menulis authorized_keys dengan chown deploy:deploy sebelum rename", async () => {
    await registerAndDeploy();
    await main(["register", "lain"], ctx().context);
    const file = env.paths.deployAuthorizedKeys;
    const before = fs.readFileSync(file, "utf8");
    const other = `${before.split("\n").find((line) => line.endsWith(" deploy-lain"))}\n`;
    /** @type {{ target: string, live: string, next: string, mode: number }[]} */
    const seen = [];
    const fake = fakeSystem({
      runHook: (cmd, args) => {
        if (cmd === "chown" && args[1] === "deploy:deploy") {
          const target = args[2] ?? "";
          seen.push({ target, live: fs.readFileSync(file, "utf8"), next: fs.readFileSync(target, "utf8"), mode: fs.statSync(target).mode & 0o777 });
        }
        return undefined;
      },
    });
    assert.equal(await main(["remove", "words"], { paths: env.paths, sys: fake.sys, ask: async () => "words" }), 0, fake.logs.join("\n"));
    assert.deepEqual(seen, [{ target: `${file}.tmp`, live: before, next: other, mode: 0o600 }]);
    assert.equal(fs.readFileSync(file, "utf8"), other);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["authorized_keys"]);
  });

  it("remove dan env-set saat app di-deploy: tidak ada yang berubah; remove melepas kuncinya", async () => {
    await registerAndDeploy();
    const app = appPaths(env.paths, "words");
    const free = holdLock(app.lock, "deploy");
    const removing = ctx(undefined, "words");
    assert.equal(await main(["remove", "words"], removing.context), 1);
    assert.match(removing.fake.logs.join("\n"), /✗ aplikasi sedang di-deploy; coba lagi nanti/);
    assert.deepEqual(removing.fake.calls, []);
    assert.ok(fs.existsSync(app.site));
    const setting = ctx();
    assert.equal(await main(["env-set", "words", "TOKEN"], { ...setting.context, readSecret: async () => "baru" }), 1);
    assert.equal(fs.readFileSync(app.env, "utf8"), "TOKEN=rahasia-sekali\n");
    free();
    assert.equal(await main(["remove", "words"], ctx(undefined, "words").context), 0);
    assert.equal(fs.existsSync(app.lock), false);
  });

  it("remove --purge: registrasi hilang sebelum kunci, jadi yang menunggu tidak menghidupkan sisa app", async () => {
    await registerAndDeploy();
    const app = appPaths(env.paths, "words");
    const real = fs.renameSync;
    /** @type {boolean[]} */
    const registered = [];
    const spy = mock.method(fs, "renameSync", (/** @type {fs.PathLike} */ from, /** @type {fs.PathLike} */ to) => {
      if (from === app.dir) registered.push(fs.existsSync(app.registration));
      return real(from, to);
    });
    try {
      assert.equal(await main(["remove", "words", "--purge"], ctx(undefined, "words").context), 0);
    } finally {
      spy.mock.restore();
    }
    assert.deepEqual(registered, [false]);
    assert.equal(fs.existsSync(app.dir), false);
  });
});

describe("perintah lain", () => {
  it("tanpa perintah / perintah tidak dikenal → bantuan, kode 1", async () => {
    const empty = ctx();
    assert.equal(await main([], empty.context), 1);
    assert.match(empty.fake.logs.join("\n"), /Pemakaian: sudo shiplite/);
    assert.equal(await main(["entah"], ctx().context), 1);
  });

  it("nama app tidak valid / belum terdaftar ditolak", async () => {
    assert.equal(await main(["register", "Bad Name"], ctx().context), 1);
    assert.equal(await main(["status", "hantu"], ctx().context), 1);
  });
});

describe("explain", () => {
  /** @param {Partial<import("../lib/failures.js").Failure>} [over] */
  const addFailure = async (over = {}) => {
    const { fake, context } = ctx();
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const run = { id: 7, attempt: 1, url: "https://github.com/contoh/words/actions/runs/7" };
    await updateFailures(context, "words", () => ({
      build: null,
      entries: [{ id: "f1", at, source: "github", sha: "abcdef1234", title: "Ubah harga", branch: "main", run, step: "Kirim ke server", rule: "ssh-key-refused", values: {}, evidence: ["deploy@server: Permission denied (publickey).", "  kode 255"], count: 1, ...over }],
    }));
    fake.logs.length = 0;
    return at;
  };
  /** @param {string[]} args */
  const explain = async (...args) => {
    const { fake, context } = ctx();
    const code = await main(["explain", ...args], context);
    return { code, text: fake.logs.join("\n"), calls: fake.calls };
  };

  it("a healthy app: one sentence and code 0", async () => {
    await registerAndDeploy();
    assert.deepEqual(await explain("words"), { code: 0, text: "Tidak ada masalah yang tercatat untuk words.", calls: [] });
  });

  it("title, what happened, what to do, evidence and the address of the build, in this order; code 1", async () => {
    await registerAndDeploy();
    const at = await addFailure();
    const { code, text, calls } = await explain("words");
    assert.equal(code, 1);
    assert.deepEqual(calls, [], "it only reads");
    assert.deepEqual(text.split("\n"), [
      "✗ Server menolak kunci deployment",
      `Deployment words gagal di GitHub pada langkah "Kirim ke server", ${at.slice(0, 16).replace("T", " ")} UTC`,
      "Commit abcdef1 (Ubah harga)",
      "",
      "Yang terjadi:",
      "  Kunci SSH di secret aplikasi ini (namanya diawali DEPLOY_SSH_KEY) tidak dikenal server. Biasanya aplikasi didaftarkan ulang atau server diganti setelah secret itu dibuat.",
      "",
      "Yang perlu dilakukan:",
      "  Perbarui sambungan GitHub aplikasi ini, lalu jalankan ulang build-nya.",
      "",
      "Bukti dari log:",
      "  deploy@server: Permission denied (publickey).",
      "    kode 255",
      "",
      "Log lengkap: https://github.com/contoh/words/actions/runs/7",
      "Versi sebelumnya tetap berjalan.",
    ]);
  });

  it("without a step, a log or a build these lines are left out; a repeated one says how often", async () => {
    await main(["register", "words"], ctx().context);
    await addFailure({ source: "server", rule: null, run: null, step: null, title: null, evidence: [], count: 3 });
    const { text } = await explain("words");
    assert.match(text, /^✗ Penyebabnya belum dikenali\nDeployment words gagal di server, \S+ \S+ UTC \(sudah 3 kali\)\nCommit abcdef1\n/);
    assert.doesNotMatch(text, /Bukti|Log lengkap|Versi sebelumnya/);
  });

  /** Add a failed deployment to the history. @param {string} at @param {string} error */
  const addFailed = (at, error) => {
    const { state } = appPaths(env.paths, "words");
    const stored = JSON.parse(fs.readFileSync(state, "utf8"));
    const last = { release: "r9", sha: "9999999eee", at, title: "Ubah\u001b[2J stok", result: "failed", error };
    fs.writeFileSync(state, JSON.stringify({ ...stored, history: [...stored.history, last] }));
  };

  it("the last deployment failed without a record: what the history says, and that there is no cause; code 1", async () => {
    await registerAndDeploy();
    // Older, so it says nothing about that deployment.
    await addFailure();
    const at = new Date(Date.now() + 2 * 3_600_000).toISOString();
    addFailed(at, "env belum diisi: LAIN\u001b[1m (sudo shiplite env words)\n  - baris kedua");
    const { code, text, calls } = await explain("words");
    assert.deepEqual([code, calls], [1, []]);
    assert.deepEqual(text.split("\n"), [
      "✗ Deployment terakhir words gagal",
      `Versi 9999999 (Ubah[2J stok), ${at.slice(0, 16).replace("T", " ")} UTC`,
      "",
      "Yang terjadi:",
      "  env belum diisi: LAIN[1m (sudo shiplite env words)",
      "    - baris kedua",
      "",
      "Penyebabnya tidak tercatat, sehingga tidak ada langkah perbaikan atau bukti dari log.",
      "Versi sebelumnya tetap berjalan.",
    ]);
  });

  it("a failure that is newer than the last deployment, or the record of it, is explained", async () => {
    await registerAndDeploy();
    const at = await addFailure();
    addFailed(at, "x");
    assert.match((await explain("words")).text, /^✗ Server menolak kunci deployment/);
    await addFailure({ at: new Date(Date.now() + 4 * 3_600_000).toISOString() });
    assert.match((await explain("words")).text, /^✗ Server menolak kunci deployment/);
  });

  it("control characters of a log or a commit never reach the terminal", async () => {
    await registerAndDeploy();
    const nasty = "a\u001b[2J\u0007\u009b31m\r\nb\u202ec\u2028d\u200fe\tf";
    await addFailure({ evidence: [nasty], title: nasty, step: nasty, sha: "abc\u001b[1m", run: { id: 1, attempt: 1, url: `https://github.com/${nasty}` } });
    const { text } = await explain("words");
    assert.doesNotMatch(text.replaceAll("\n", ""), /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    // A line of a log cannot look like one of the command.
    assert.doesNotMatch(text, /^b/m);
    assert.match(text, /^ {2}a\[2J31mbcde {2}f$/m);
  });

  it("an app that is not registered is refused, and so is --space", async () => {
    assert.deepEqual(await explain("hantu"), { code: 1, text: '✗ aplikasi "hantu" belum terdaftar', calls: [] });
    assert.match((await explain()).text, /nama aplikasi wajib diisi/);
    assert.match((await explain("hantu", "--space", "main")).text, /--space tidak berlaku/);
    assert.match(USAGE, /^ {2}explain <nama> /m);
  });
});

describe("text of an app in the terminal of root", () => {
  const EVIL = "\x1b]0;judul palsu\x07\x1b[2J\x1b[1;1H\x9b2J\u202e\x7f";
  const clean = (/** @type {string[]} */ logs) => assert.doesNotMatch(logs.join("\n"), /(?!\n)[\p{Cc}\p{Cf}]/u);
  /** @param {string[]} args @param {import("./helpers.js").FakeOptions} [options] @param {string} [answer] */
  const run = async (args, options, answer) => {
    const { fake, context } = ctx(undefined, answer, options);
    const code = await main(args, context);
    clean(fake.logs);
    return { code, text: fake.logs.join("\n") };
  };

  it("status, list and explain show what is stored without its commands, also when an older version stored it", async () => {
    await registerAndDeploy();
    const file = appPaths(env.paths, "words").state;
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    const failed = { ...state.current, title: `Ubah ${EVIL}harga`, at: "2026-12-24T01:00:00.000Z", result: "failed", error: `deploy.json tidak valid:\n  - ${EVIL}headers` };
    fs.writeFileSync(file, JSON.stringify({ ...state, current: { ...state.current, title: `Judul ${EVIL}lama` }, history: [...state.history, failed] }));
    assert.match((await run(["status", "words"])).text, /failed {2}\(deploy\.json tidak valid:\n {2}- 2Jheaders\)/);
    await run(["list"]);
    await run(["list", "--json"]);
    assert.match((await run(["explain", "words"])).text, /headers/);
  });

  it("an error, the log of an app that a rollback prints, and the report of a job", async () => {
    await registerAndDeploy();
    assert.match((await run(["status", `hantu${EVIL}`])).text, /hantu/);
    const refuses = { runHook: (/** @type {string} */ cmd, /** @type {string[]} */ args) => (cmd === "systemctl" && args[0] === "restart" ? { status: 1, stdout: "", stderr: `Job ${EVIL}gagal` } : undefined) };
    assert.match((await run(["restart", "words"], refuses)).text, /^✗ .*gagal/s);

    const archive = makeArchive(env.root, nodeManifest("words"), NODE_FILES);
    const later = fakeSystem();
    const { now } = later.sys;
    later.sys.now = () => new Date(now().getTime() + 3_600_000);
    await deploy({ paths: env.paths, sys: later.sys, name: "words", sha: "abcdef2", archive, stableMs: 0 });
    const prints = { restarts: () => 1, runHook: (/** @type {string} */ cmd) => (cmd === "journalctl" ? { status: 0, stdout: `baris ${EVIL}aplikasi\n`, stderr: "" } : undefined) };
    assert.match((await run(["rollback", "words"], prints)).text, /baris 2Japlikasi/);

    await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Toko", limits: null });
    assert.match((await run(["space", "move", "words", "toko"], refuses, "words")).text, /gagal/);
  });
});

describe("app exec", () => {
  it("systemd-run sebagai user app, env dari shared/.env, folder release aktif; node → path absolut", async () => {
    await main(["register", "words"], ctx().context);
    assert.deepEqual(execArgs(env.paths, "words", ["node", "dist/cli/user-create.js", "--admin"], true), [
      "--quiet",
      "--wait",
      "--collect",
      "--pty",
      "--uid=app-words",
      "--gid=app-words",
      "--slice=shiplite-main.slice",
      "--property",
      "ProtectProc=invisible",
      "--property",
      `TemporaryFileSystem=${env.paths.apps}:ro`,
      "--property",
      `BindPaths=${appPaths(env.paths, "words").dir}`,
      "--property",
      `EnvironmentFile=${appPaths(env.paths, "words").env}`,
      "--property",
      `WorkingDirectory=${appPaths(env.paths, "words").current}`,
      "--setenv=NODE_ENV=production",
      "--",
      "/usr/bin/node",
      "dist/cli/user-create.js",
      "--admin",
    ]);
    assert.equal(execArgs(env.paths, "words", ["ls"], false)[3], "--pipe");
  });

  it("app python: \"python\" = python3.<versi deploy.json> dengan PYTHONPATH=vendor", async () => {
    await main(["register", "tools"], ctx().context);
    const archive = makeArchive(env.root, pythonManifest("tools"), PYTHON_FILES);
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "tools", sha: "a1b2c3d", archive, stableMs: 0 });
    const args = execArgs(env.paths, "tools", ["python", "-m", "flask", "routes"], false);
    assert.deepEqual(args.slice(args.indexOf("--") - 2), [
      "--setenv=PYTHONPATH=vendor",
      "--setenv=PYTHONDONTWRITEBYTECODE=1",
      "--",
      "/usr/bin/python3.12",
      "-m",
      "flask",
      "routes",
    ]);
  });

  it("exec in a PHP app: php is the PHP CLI of its version, and PHP_BINARY names it for child processes", async () => {
    await main(["register", "toko"], ctx().context);
    const archive = makeArchive(env.root, phpManifest("toko", { php_ini: "config/php" }), { ...PHP_FILES, "config/php/a.ini": "x=1\n" });
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "toko", sha: "a1b2c3d", archive, stableMs: 0 });
    const app = appPaths(env.paths, "toko");
    const args = execArgs(env.paths, "toko", ["php", "artisan", "migrate"], false);
    assert.deepEqual(args.slice(args.indexOf("--") - 3), [
      `--setenv=PHP_BINARY=/usr/bin/php8.4`,
      `--setenv=PHPRC=${app.current}/.shiplite`,
      `--setenv=PHP_INI_SCAN_DIR=:${app.current}/config/php`,
      "--",
      `/usr/bin/php8.4`,
      "artisan",
      "migrate",
    ]);
  });

  it("exec app binary: perintah biasa (ls) tidak diubah jadi file di release; ./program tetap di release", async () => {
    await main(["register", "api"], ctx().context);
    const archive = makeArchive(env.root, binaryManifest("api"), BINARY_FILES, {}, { api: 0o755 });
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha: "a1b2c3d", archive, stableMs: 0 });
    const app = appPaths(env.paths, "api");
    const after = (/** @type {string[]} */ args) => args.slice(args.indexOf("--") + 1);
    assert.deepEqual(after(execArgs(env.paths, "api", ["ls", "-la"], false)), ["ls", "-la"]);
    assert.deepEqual(after(execArgs(env.paths, "api", ["./api", "--version"], false)), [`${app.current}/api`, "--version"]);
  });

  it("tanpa perintah / app belum deploy ditolak", async () => {
    await main(["register", "words"], ctx().context);
    const noCmd = ctx();
    assert.equal(await main(["exec", "words"], noCmd.context), 1);
    assert.match(noCmd.fake.logs.join("\n"), /perintah wajib diisi/);
    const notDeployed = ctx();
    assert.equal(await main(["exec", "words", "ls"], notDeployed.context), 1);
    assert.match(notDeployed.fake.logs.join("\n"), /belum pernah di-deploy/);
  });
});

describe("perintah DNS (dns-setup, dns-status, dns-sync, dns-origin, remove)", () => {
  const TOKEN = "cf-token-rahasia-123";
  const SERVER_IP = "203.0.113.10";
  const OTHER_IP = "198.51.100.20";
  const ORIGIN = "origin.example.com";

  /** @typedef {import("./helpers.js").ZoneRecord} ZoneRecord */

  /**
   * @param {string} id
   * @param {string} type
   * @param {string} name
   * @param {string} content
   * @param {string | null} comment
   * @returns {ZoneRecord}
   */
  const zr = (id, type, name, content, comment) => ({ zoneId: "z1", id, type, name, content, proxied: true, comment });
  const ownOrigin = (/** @type {string} */ ip) => zr("o1", "A", ORIGIN, ip, "shiplite: origin");

  /**
   * @param {ReturnType<typeof fakeCloudflare>} cf
   * @param {{ answers?: string[], secret?: string, detected?: string }} [opts]
   */
  function dnsCtx(cf, opts = {}) {
    const fake = fakeSystem();
    const answers = [...(opts.answers ?? [])];
    return {
      fake,
      context: {
        paths: env.paths,
        sys: fake.sys,
        cloudflare: cf.factory,
        ask: async () => answers.shift() ?? "",
        readSecret: async () => opts.secret ?? TOKEN,
        detectIp: async () => opts.detected ?? SERVER_IP,
      },
    };
  }

  /**
   * Register + deploy tanpa dns.json (Cloudflare belum dipakai).
   * @param {string} name
   * @param {number} port
   */
  async function deployApp(name, port) {
    await main(["register", name], ctx().context);
    const archive = makeArchive(env.root, nodeManifest(name, { port }), NODE_FILES);
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name, sha: "abcdef1", archive, stableMs: 0 });
  }

  /** @param {string} domain */
  function addCertificate(domain) {
    const dir = path.join(env.paths.caddyCertificates, "acme-v02.api.letsencrypt.org-directory", domain);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${domain}.crt`), "cert");
  }

  /** @param {ReturnType<typeof fakeCloudflare>} cf @param {string} name */
  const named = (cf, name) => cf.records.filter((r) => r.name === name && ["A", "AAAA", "CNAME"].includes(r.type));
  const WRITES = /^(createRecord|updateRecord|deleteRecord|replaceRecords)/;

  it("dns-setup --ip: token diverifikasi, config 600 disimpan, tidak ada record yang ditulis", async () => {
    const cf = fakeCloudflare({ records: exampleZoneRecords() });
    const { context, fake } = dnsCtx(cf);
    assert.equal(await main(["dns-setup", "--ip", SERVER_IP], context), 0);
    assert.deepEqual(readDnsConfig(env.paths), { apiToken: TOKEN, originIp: SERVER_IP });
    assert.equal(fs.statSync(env.paths.dnsConfig).mode & 0o777, 0o600);
    assert.deepEqual(cf.calls.filter((c) => WRITES.test(c)), []);
    assert.ok(fake.logs.some((l) => l.includes("example.com")));
    assert.ok(!fake.logs.join("\n").includes(TOKEN));
  });

  it("dns-setup tanpa --ip: IP terdeteksi dipakai setelah dijawab 'ya'", async () => {
    const cf = fakeCloudflare();
    assert.equal(await main(["dns-setup"], dnsCtx(cf, { answers: ["ya"] }).context), 0);
    assert.equal(readDnsConfig(env.paths)?.originIp, SERVER_IP);
  });

  it("dns-setup tanpa --ip: jawaban IPv4 lain dipakai", async () => {
    const cf = fakeCloudflare();
    assert.equal(await main(["dns-setup"], dnsCtx(cf, { answers: ["192.0.2.7"] }).context), 0);
    assert.equal(readDnsConfig(env.paths)?.originIp, "192.0.2.7");
  });

  it("dns-setup dibatalkan: config tidak ditulis", async () => {
    const cf = fakeCloudflare();
    const { context, fake } = dnsCtx(cf, { answers: ["tidak"] });
    assert.equal(await main(["dns-setup"], context), 1);
    assert.equal(readDnsConfig(env.paths), null);
    assert.ok(fake.logs.some((l) => l.includes("203.0.113.10")), "IP terdeteksi ditampilkan sebelum ditanya");
    assert.ok(fake.logs.some((l) => l.includes("dibatalkan")));
  });

  it("dns-setup dengan token yang tidak bisa dipakai: gagal, config tidak ditulis", async () => {
    const cf = fakeCloudflare({ down: true });
    const { context, fake } = dnsCtx(cf);
    assert.equal(await main(["dns-setup", "--ip", SERVER_IP], context), 1);
    assert.equal(readDnsConfig(env.paths), null);
    assert.deepEqual(cf.tokens, [TOKEN]);
    assert.ok(fake.logs.some((l) => l.includes("tidak dapat dihubungi")));
  });

  it("dns-setup ulang dengan token kosong: token lama dipakai, IP diganti", async () => {
    writeDnsConfig(env.paths, { apiToken: "token-lama", originIp: OTHER_IP });
    const cf = fakeCloudflare();
    assert.equal(await main(["dns-setup", "--ip", SERVER_IP], dnsCtx(cf, { secret: "" }).context), 0);
    assert.deepEqual(readDnsConfig(env.paths), { apiToken: "token-lama", originIp: SERVER_IP });
    assert.deepEqual(cf.tokens, ["token-lama"]);
  });

  it("dns-status: origin per zone dan status tiap domain", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(SERVER_IP), zr("a1", "A", "words.example.com", SERVER_IP, null)] });
    const { context, fake } = dnsCtx(cf);
    assert.equal(await main(["dns-status"], context), 0);
    const text = fake.logs.join("\n");
    assert.match(text, /origin\.example\.com: 203\.0\.113\.10 \(server ini\)/);
    assert.match(text, /words\.example\.com \(words\): manual \(dapat diambil alih\)/);
    assert.deepEqual(cf.calls.filter((c) => WRITES.test(c)), []);
  });

  it("dns-status tanpa dns.json: gagal dengan petunjuk dns-setup", async () => {
    const { context, fake } = dnsCtx(fakeCloudflare());
    assert.equal(await main(["dns-status"], context), 1);
    assert.ok(fake.logs.some((l) => l.includes("sudo shiplite dns-setup")));
  });

  it("dns-sync: A manual semua app diambil alih", async () => {
    await deployApp("words", 4300);
    await deployApp("kata", 4301);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({
      records: [
        ...exampleZoneRecords(),
        ownOrigin(SERVER_IP),
        zr("a1", "A", "words.example.com", SERVER_IP, null),
        zr("a2", "A", "kata.example.com", SERVER_IP, null),
      ],
    });
    assert.equal(await main(["dns-sync"], dnsCtx(cf).context), 0);
    assert.equal(named(cf, "words.example.com")[0]?.comment, "shiplite: app words");
    assert.equal(named(cf, "kata.example.com")[0]?.comment, "shiplite: app kata");
  });

  it("dns-sync: satu app bentrok → exit 1, app lain tetap diproses", async () => {
    await deployApp("words", 4300);
    await deployApp("kata", 4301);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({
      records: [...exampleZoneRecords(), ownOrigin(SERVER_IP), zr("a1", "A", "kata.example.com", OTHER_IP, null), zr("a2", "A", "words.example.com", SERVER_IP, null)],
    });
    const { context, fake } = dnsCtx(cf);
    assert.equal(await main(["dns-sync"], context), 1);
    assert.ok(fake.logs.some((l) => l.startsWith("✗ kata")));
    assert.equal(named(cf, "words.example.com")[0]?.type, "CNAME");
  });

  it("dns-sync untuk panel memakai domain dari panel.json", async () => {
    installPanelBundle(env.paths);
    // Satu jam untuk semua deploy panel di test ini (nama release memuat cap waktu).
    const clock = fakeSystem().sys.now;
    /** @param {ReturnType<typeof fakeCloudflare>} cf */
    const panelCtx = (cf) => {
      const made = dnsCtx(cf);
      made.fake.sys.now = clock;
      return made;
    };
    assert.equal(await main(["panel-deploy", "--domain", "panel.example.com"], { ...panelCtx(fakeCloudflare()).context, env: {} }), 0);
    assert.deepEqual(readActiveManifest(env.paths, "panel")?.domains, []);

    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(SERVER_IP), zr("a1", "A", "panel.example.com", SERVER_IP, null)] });
    const all = dnsCtx(cf);
    assert.equal(await main(["dns-sync"], all.context), 0, all.fake.logs.join("\n"));
    assert.equal(named(cf, "panel.example.com")[0]?.type, "CNAME");
    assert.equal(named(cf, "panel.example.com")[0]?.comment, "shiplite: app panel");
    assert.ok(!all.fake.logs.some((l) => l.includes("tanpa domain")), all.fake.logs.join("\n"));

    // Satu app: record yang terhapus dibuat lagi.
    cf.records.splice(cf.records.findIndex((r) => r.name === "panel.example.com"), 1);
    const one = dnsCtx(cf);
    assert.equal(await main(["dns-sync", "panel"], one.context), 0, one.fake.logs.join("\n"));
    assert.equal(named(cf, "panel.example.com")[0]?.comment, "shiplite: app panel");

    // Domain panel dilepas: record dihapus oleh panel-deploy, dns-sync melewati panel.
    assert.equal(await main(["panel-deploy", "--no-domain"], { ...panelCtx(cf).context, env: {} }), 0);
    assert.deepEqual(named(cf, "panel.example.com"), []);
    const none = dnsCtx(cf);
    assert.equal(await main(["dns-sync"], none.context), 0);
    assert.ok(none.fake.logs.includes("[dns] panel: tanpa domain, dilewati"), none.fake.logs.join("\n"));
  });

  it("dns-origin: origin dipindah ke server ini setelah PINDAH, lalu Caddy di-reload", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    addCertificate("words.example.com");
    const app = zr("c1", "CNAME", "words.example.com", ORIGIN, "shiplite: app words");
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(OTHER_IP), app] });
    const { context, fake } = dnsCtx(cf, { answers: ["PINDAH"] });
    assert.equal(await main(["dns-origin"], context), 0);
    assert.equal(named(cf, ORIGIN)[0]?.content, SERVER_IP);
    assert.deepEqual(named(cf, "words.example.com"), [app]);
    assert.ok(fake.calls.includes("systemctl reload caddy"));
    assert.ok(fake.logs.some((l) => l.includes(`${OTHER_IP} → ${SERVER_IP}`)));
  });

  it("dns-origin menolak kalau sertifikat domain app belum ada di server ini", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(OTHER_IP)] });
    const { context, fake } = dnsCtx(cf, { answers: ["PINDAH"] });
    assert.equal(await main(["dns-origin"], context), 1);
    assert.equal(named(cf, ORIGIN)[0]?.content, OTHER_IP);
    assert.ok(fake.logs.some((l) => l.includes("words.example.com")));
  });

  it("dns-origin menolak kalau zone yang dipindah punya domain app yang belum di-deploy di sini", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    addCertificate("words.example.com");
    const cf = fakeCloudflare({
      records: [
        ...exampleZoneRecords(),
        ownOrigin(OTHER_IP),
        zr("c1", "CNAME", "words.example.com", ORIGIN, "shiplite: app words"),
        zr("c2", "CNAME", "kata.example.com", ORIGIN, "shiplite: app kata"),
      ],
    });
    const { context, fake } = dnsCtx(cf, { answers: ["PINDAH"] });
    assert.equal(await main(["dns-origin"], context), 1);
    assert.equal(named(cf, ORIGIN)[0]?.content, OTHER_IP);
    assert.ok(fake.logs.some((l) => l.includes("kata")));
    assert.equal(await main(["dns-origin", "--force"], dnsCtx(cf, { answers: ["PINDAH"] }).context), 0);
    assert.equal(named(cf, ORIGIN)[0]?.content, SERVER_IP);
  });

  it("dns-origin: origin dan record app berkomentar lama dikenali; origin yang dipindah tetap berkomentar lama (jalan mundur)", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    addCertificate("words.example.com");
    const cf = fakeCloudflare({
      records: [
        ...exampleZoneRecords(),
        zr("o1", "A", ORIGIN, OTHER_IP, LEGACY_ORIGIN_COMMENT),
        zr("c1", "CNAME", "words.example.com", ORIGIN, `${LEGACY_APP_COMMENT_PREFIX}words`),
        zr("c2", "CNAME", "kata.example.com", ORIGIN, `${LEGACY_APP_COMMENT_PREFIX}kata`),
      ],
    });
    // kata (record berkomentar lama) belum di-deploy di sini: ikut terhitung, jadi ditolak tanpa --force.
    const { context, fake } = dnsCtx(cf, { answers: ["PINDAH"] });
    assert.equal(await main(["dns-origin"], context), 1);
    assert.ok(fake.logs.some((l) => l.includes("kata")));
    assert.equal(named(cf, ORIGIN)[0]?.content, OTHER_IP);
    assert.equal(await main(["dns-origin", "--force"], dnsCtx(cf, { answers: ["PINDAH"] }).context), 0);
    assert.deepEqual(
      named(cf, ORIGIN).map(({ id, content, comment }) => ({ id, content, comment })),
      [{ id: "o1", content: SERVER_IP, comment: LEGACY_ORIGIN_COMMENT }],
    );
    assert.deepEqual(
      ["words.example.com", "kata.example.com"].map((d) => named(cf, d)[0]?.comment),
      [`${LEGACY_APP_COMMENT_PREFIX}words`, `${LEGACY_APP_COMMENT_PREFIX}kata`],
    );
  });

  it("dns-origin --force melewati cek sertifikat", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(OTHER_IP)] });
    assert.equal(await main(["dns-origin", "--force"], dnsCtx(cf, { answers: ["PINDAH"] }).context), 0);
    assert.equal(named(cf, ORIGIN)[0]?.content, SERVER_IP);
  });

  it("dns-origin: konfirmasi selain PINDAH (persis) membatalkan", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    addCertificate("words.example.com");
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(OTHER_IP)] });
    const { context, fake } = dnsCtx(cf, { answers: ["pindah"] });
    assert.equal(await main(["dns-origin"], context), 1);
    assert.equal(named(cf, ORIGIN)[0]?.content, OTHER_IP);
    assert.ok(fake.logs.some((l) => l.includes("PINDAH")), "konfirmasi diminta");
    assert.ok(fake.logs.some((l) => l.includes("dibatalkan")));
  });

  it("dns-origin: origin manual (tanpa penanda) tidak disentuh", async () => {
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), zr("o9", "A", ORIGIN, OTHER_IP, null)] });
    const { context, fake } = dnsCtx(cf, { answers: ["PINDAH"] });
    assert.equal(await main(["dns-origin"], context), 0);
    assert.equal(named(cf, ORIGIN)[0]?.content, OTHER_IP);
    assert.ok(fake.logs.some((l) => l.includes("Semua origin sudah mengarah ke server ini")));
  });

  it("remove menghapus record DNS milik app di zone yang origin-nya server ini", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(SERVER_IP), zr("c1", "CNAME", "words.example.com", ORIGIN, "shiplite: app words")] });
    assert.equal(await main(["remove", "words"], dnsCtx(cf, { answers: ["words"] }).context), 0);
    assert.deepEqual(named(cf, "words.example.com"), []);
  });

  it("remove di server yang bukan origin aktif: record tetap, app tetap dihapus", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(OTHER_IP), zr("c1", "CNAME", "words.example.com", ORIGIN, "shiplite: app words")] });
    const { context, fake } = dnsCtx(cf, { answers: ["words"] });
    assert.equal(await main(["remove", "words"], context), 0);
    assert.equal(named(cf, "words.example.com").length, 1);
    assert.ok(!fs.existsSync(appPaths(env.paths, "words").registration));
    assert.ok(fake.logs.some((l) => l.includes("bukan origin aktif")));
  });
});

describe("worker di CLI", () => {
  const QUEUE = { queue: { start: ["php", "artisan", "queue:work"] } };
  async function deployToko() {
    await main(["register", "toko"], ctx().context);
    const archive = makeArchive(env.root, phpManifest("toko", { workers: QUEUE }), PHP_FILES);
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "toko", sha: "a1b2c3d", archive, stableMs: 0 });
  }
  const dropInDir = () => path.join(env.paths.systemdDir, "app-worker@toko:queue.service.d");

  it("remove menghentikan dan membersihkan worker", async () => {
    await deployToko();
    assert.ok(fs.existsSync(dropInDir()));
    const { fake, context } = ctx(undefined, "toko");
    assert.equal(await main(["remove", "toko"], context), 0);
    assert.equal(fs.existsSync(dropInDir()), false);
    const stop = fake.calls.indexOf("systemctl disable --now --quiet app-worker@toko:queue.service");
    assert.ok(stop >= 0 && stop < fake.calls.indexOf("systemctl disable --now --quiet app@toko.service"), fake.calls.join("\n"));
  });

  it("logs --worker memakai unit worker; worker tak dikenal ditolak", async () => {
    await deployToko();
    assert.deepEqual(logsArgs(env.paths, "toko", { count: "50", follow: false, worker: "queue" }), [
      "-u",
      "app-worker@toko:queue.service",
      "--no-pager",
      "-o",
      "short-iso",
      "-n",
      "50",
    ]);
    assert.equal(logsArgs(env.paths, "toko", { count: "100", follow: true, worker: null })[1], "app@toko.service");
    const bad = ctx();
    assert.equal(await main(["logs", "toko", "--worker", "hantu"], bad.context), 1);
    assert.match(bad.fake.logs.join("\n"), /worker "hantu" tidak ada/);
  });

  it("status menampilkan worker", async () => {
    await deployToko();
    const { fake, context } = ctx();
    assert.equal(await main(["status", "toko"], context), 0);
    const info = JSON.parse(fake.logs[0] ?? "{}");
    assert.deepEqual(info.workers, [{ name: "queue", status: "active" }]);
  });
});

describe("app version", () => {
  it("version: membaca VERSION dan COMMIT; tanpa file → 'Shiplite dev'", async () => {
    const run = async () => {
      const { fake, context } = ctx();
      assert.equal(await main(["version"], context), 0);
      return fake.logs;
    };
    assert.deepEqual(await run(), ["Shiplite dev"]);

    fs.mkdirSync(env.paths.libDir, { recursive: true });
    fs.writeFileSync(env.paths.commitFile, `${"a1b2c3d4e5".repeat(4)}\n`);
    assert.deepEqual(await run(), ["Shiplite dev"], "COMMIT tanpa VERSION tetap dev");

    fs.writeFileSync(env.paths.versionFile, "0.1.0\n");
    assert.deepEqual(await run(), ["Shiplite 0.1.0 (a1b2c3d)"]);

    fs.rmSync(env.paths.commitFile);
    assert.deepEqual(await run(), ["Shiplite 0.1.0"]);
  });

  it("lokasi VERSION, COMMIT, dan bundle panel ada di libDir", () => {
    const paths = platformPaths();
    assert.equal(paths.versionFile, "/usr/local/lib/shiplite/VERSION");
    assert.equal(paths.commitFile, "/usr/local/lib/shiplite/COMMIT");
    assert.equal(paths.panelBundle, "/usr/local/lib/shiplite/panel");
    for (const key of /** @type {const} */ (["versionFile", "commitFile", "panelBundle"])) {
      assert.equal(path.dirname(paths[key]), paths.libDir, key);
    }
  });
});

describe("app runtime", () => {
  /** @type {typeof fetch} */
  const noNetwork = async (input) => {
    throw new Error(`test tidak boleh mengunduh: ${String(input)}`);
  };

  it("runtime add dengan bahasa tak dikenal → pesan error dan kode 1", async () => {
    const { fake, context } = ctx();
    assert.equal(await main(["runtime", "add", "ruby", "3.3"], { ...context, fetch: noNetwork }), 1);
    assert.deepEqual(fake.logs, ["✗ bahasa tidak dikenal: ruby"]);
  });

  it("runtime ensure --runtime none di server baru: setup.json kosong, tanpa unduhan", async () => {
    const { fake, context } = ctx();
    assert.equal(await main(["runtime", "ensure", "--runtime", "none"], { ...context, fetch: noNetwork }), 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(env.paths.setupConfig, "utf8")), { runtimes: [] });
    assert.match(fake.logs.join("\n"), /Runtime tercatat: \(tidak ada\)/);
  });

  it("runtime add, list, and update of PHP, which comes from apt", async () => {
    const apt = fakeApt({ newest: { "8.4": "8.4.28" } });
    const processes = fakeProcesses(env.root);
    const { fake, context } = ctx(undefined, undefined, { runHook: (cmd, args) => processes.runHook(cmd, args) ?? apt.runHook(cmd, args) });
    const run = async (/** @type {string[]} */ ...args) => {
      fake.logs.length = 0;
      const code = await main(["runtime", ...args], { ...context, fetch: noNetwork });
      return [code, ...fake.logs];
    };
    // Shiplite itself downloads nothing for it, also not the key: apt does the rest.
    assert.deepEqual(await run("add", "php", "8.4"), [0, "Memasang PHP 8.4 dari packages.sury.org", "✓ PHP 8.4.28 terpasang"]);
    assert.deepEqual(await run("list"), [0, "BAHASA  VERSI  TERPASANG  DIPAKAI", "php     8.4    8.4.28     -"]);
    assert.deepEqual((await run("update", "php", "8.4")).at(-1), "✓ PHP 8.4 sudah versi terbaru (8.4.28)");
    apt.newest["8.4"] = "8.4.29";
    assert.deepEqual((await run("update", "php", "8.4")).at(-1), "✓ PHP 8.4: 8.4.28 → 8.4.29");
    // Nothing newer, but an app was not restarted since the last update.
    await main(["register", "toko"], context);
    const archive = makeArchive(env.root, phpManifest("toko"), PHP_FILES);
    await deploy({ paths: env.paths, sys: fake.sys, name: "toko", sha: "a1b2c3d", archive, stableMs: 0 });
    processes.set("app@toko.service", [{ exe: "/usr/sbin/php-fpm8.4 (deleted)" }]);
    assert.deepEqual((await run("update", "php", "8.4")).at(-1), "✓ PHP 8.4 (8.4.29): dimulai ulang karena masih memakai PHP lama: toko");
  });

  it("runtime list: tabel bahasa, versi, terpasang, dipakai", async () => {
    const { fake, context } = ctx();
    assert.equal(await main(["runtime", "ensure", "--runtime", "python:3.12,go"], { ...context, fetch: noNetwork }), 0);
    fake.logs.length = 0;
    assert.equal(await main(["runtime", "list"], context), 0);
    assert.deepEqual(fake.logs, [
      "BAHASA  VERSI  TERPASANG  DIPAKAI",
      "python  3.12   3.12.3     -",
      "go      -      -          -",
    ]);
  });
});

describe("panel-setup-code dan panel-user", () => {
  const IP = "203.0.113.10";
  const CODE = JSON.stringify({ code: "7KQM-2XPA", expiresAt: "2026-12-22T11:00:00.000Z", username: null });

  /** @param {string[]} deployArgs */
  async function installPanel(deployArgs) {
    installPanelBundle(env.paths);
    const fake = fakeSystem();
    const code = await main(["panel-deploy", ...deployArgs], { paths: env.paths, sys: fake.sys, env: {}, detectIp: async () => IP });
    assert.equal(code, 0, fake.logs.join("\n"));
  }

  function issueCert() {
    const dir = path.join(env.paths.caddyCertificates, "acme-v02.api.letsencrypt.org-directory", IP);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${IP}.crt`), "cert\n");
  }

  /** @param {{ status?: number, stdout?: string, stderr?: string }} [result] */
  function panelRun(result = {}) {
    const fake = fakeSystem();
    /** @type {string[][]} */
    const cliCalls = [];
    /** @type {number[]} */
    const sleeps = [];
    fake.sys.sleep = async (ms) => {
      sleeps.push(ms);
    };
    const context = {
      paths: env.paths,
      sys: fake.sys,
      certWaitMs: 0,
      panelCli: (/** @type {string[]} */ args) => {
        cliCalls.push(args);
        return { status: result.status ?? 0, stdout: result.stdout ?? `${CODE}\n`, stderr: result.stderr ?? "" };
      },
    };
    return { fake, context, cliCalls, sleeps };
  }

  it("panel-setup-code: sertifikat IP ada => 'Buka https://203.0.113.10 — kode setup: 7KQM-2XPA (berlaku 60 menit)'", async () => {
    await installPanel(["--ip", IP]);
    issueCert();
    const { fake, context, cliCalls } = panelRun();
    assert.equal(await main(["panel-setup-code"], context), 0);
    assert.deepEqual(cliCalls, [["first"]]);
    assert.deepEqual(fake.logs, ["Buka https://203.0.113.10 — kode setup: 7KQM-2XPA (berlaku 60 menit)"]);
  });

  it("panel-setup-code: sertifikat tidak ada setelah menunggu => baris kode + peringatan + jalan cadangan", async () => {
    await installPanel(["--ip", IP]);
    const { fake, context, sleeps } = panelRun();
    assert.equal(await main(["panel-setup-code"], { ...context, certWaitMs: 7000 }), 0);
    assert.deepEqual(sleeps, [3000, 3000, 3000], "periksa setiap 3 detik melalui sys.sleep sampai certWaitMs melalui");
    assert.deepEqual(fake.logs, [
      "Kode setup: 7KQM-2XPA (berlaku 60 menit)",
      "! Panel belum dapat dibuka melalui https://203.0.113.10 (sertifikat belum terbit). Periksa: sudo shiplite check",
      "  Akses cadangan: ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>, lalu buka http://localhost:4600",
    ]);
  });

  it("panel-setup-code: sertifikat terbit saat menunggu => tidak menunggu lagi", async () => {
    await installPanel(["--ip", IP]);
    const { fake, context } = panelRun();
    let waits = 0;
    fake.sys.sleep = async () => {
      waits += 1;
      issueCert();
    };
    assert.equal(await main(["panel-setup-code"], { ...context, certWaitMs: 90_000 }), 0);
    assert.equal(waits, 1);
    assert.equal(fake.logs[0], "Buka https://203.0.113.10 — kode setup: 7KQM-2XPA (berlaku 60 menit)");
  });

  it("panel-setup-code: pintu IP tertutup, ada domain => URL domain", async () => {
    await installPanel(["--ip", IP, "--domain", "panel.example.com"]);
    assert.equal(await main(["panel-ip", "off"], { paths: env.paths, sys: fakeSystem().sys, env: {} }), 0);
    const { fake, context, sleeps } = panelRun();
    assert.equal(await main(["panel-setup-code"], context), 0);
    assert.deepEqual(sleeps, []);
    assert.deepEqual(fake.logs, ["Buka https://panel.example.com — kode setup: 7KQM-2XPA (berlaku 60 menit)"]);
  });

  it("panel-setup-code: CLI panel exit 1 => pesan stderr diteruskan, exit 1", async () => {
    await installPanel(["--ip", IP]);
    issueCert();
    const { fake, context } = panelRun({ status: 1, stdout: "", stderr: "admin pertama sudah ada\n" });
    assert.equal(await main(["panel-setup-code"], context), 1);
    assert.deepEqual(fake.logs, ["✗ admin pertama sudah ada"]);
  });

  it("panel-setup-code: exit 0 tanpa satu objek JSON berkode => gagal; panel belum dipasang => gagal", async () => {
    await installPanel(["--ip", IP]);
    issueCert();
    for (const stdout of ["", "bukan json\n", '{"expiresAt":"x"}\n', `${CODE}\n${CODE}\n`, '{"code":7}\n']) {
      const { fake, context } = panelRun({ stdout });
      assert.equal(await main(["panel-setup-code"], context), 1, stdout);
      assert.deepEqual(fake.logs, ["✗ CLI panel tidak mengeluarkan kode setup"]);
    }
    fs.rmSync(env.paths.panelConfig);
    const { fake, context, cliCalls } = panelRun();
    assert.equal(await main(["panel-setup-code"], context), 1);
    assert.deepEqual(fake.logs, ["✗ panel belum dipasang: sudo shiplite panel-deploy"]);
    assert.deepEqual(cliCalls, []);
  });

  it("panel-user add/reset: argumen ke panelCli dan teks keluaran persis", async () => {
    await installPanel(["--ip", IP]);
    const add = panelRun({ stdout: `${JSON.stringify({ code: "7KQM-2XPA", expiresAt: "x", username: "budi" })}\n` });
    assert.equal(await main(["panel-user", "add", "budi"], add.context), 0);
    assert.deepEqual(add.cliCalls, [["add", "budi"]]);
    assert.deepEqual(add.fake.logs, ["Kode untuk budi: 7KQM-2XPA (berlaku 60 menit). Buka https://203.0.113.10/setup"]);

    await main(["panel-deploy", "--domain", "panel.example.com"], { paths: env.paths, sys: fakeSystem().sys, env: {}, detectIp: async () => IP });
    const reset = panelRun({ stdout: `${JSON.stringify({ code: "ABCD-2345", expiresAt: "x", username: "budi" })}\n` });
    assert.equal(await main(["panel-user", "reset", "budi"], reset.context), 0);
    assert.deepEqual(reset.cliCalls, [["reset", "budi"]]);
    assert.deepEqual(reset.fake.logs, [
      "Kode untuk budi: ABCD-2345 (berlaku 60 menit). Buka https://panel.example.com/setup",
      "Kata sandi dan 2FA lama budi tidak berlaku lagi setelah kode dipakai.",
    ]);

    const bad = panelRun();
    assert.equal(await main(["panel-user", "hapus", "budi"], bad.context), 1);
    assert.equal(await main(["panel-user", "add"], bad.context), 1);
    assert.deepEqual(bad.cliCalls, []);
  });

  it("panelCli bawaan: panel belum ter-deploy ditolak sebelum spawn", async () => {
    fs.mkdirSync(path.dirname(env.paths.panelConfig), { recursive: true });
    fs.writeFileSync(
      env.paths.panelConfig,
      JSON.stringify({ version: 2, ip: IP, ipOpen: true, domain: null, access: null, ipTls: "acme" }),
    );
    const fake = fakeSystem();
    assert.equal(await main(["panel-user", "add", "budi"], { paths: env.paths, sys: fake.sys, certWaitMs: 0 }), 1);
    assert.deepEqual(fake.logs, ["✗ panel belum dipasang: sudo shiplite panel-deploy"]);
  });
});

describe("perintah pintu tunnel", () => {
  const IP = "203.0.113.10";
  const AUD = "aud-uji-0123456789abcdef";
  const CODE = JSON.stringify({ code: "7KQM-2XPA", expiresAt: "2026-12-22T11:00:00.000Z", username: null });
  const SSH = `ssh -L 4600:127.0.0.1:4600 budi@${IP}  lalu buka http://localhost:4600`;
  const offline = /** @type {typeof fetch} */ (async () => {
    throw new TypeError("fetch failed");
  });

  /** @param {{ fetch?: typeof fetch, env?: Record<string, string>, tunnelWaitMs?: number }} [opts] */
  function run(opts = {}) {
    const fake = fakeSystem();
    /** @type {number[]} */
    const sleeps = [];
    fake.sys.sleep = async (ms) => {
      sleeps.push(ms);
    };
    const context = {
      paths: env.paths,
      sys: fake.sys,
      env: opts.env ?? { SUDO_USER: "budi" },
      fetch: opts.fetch ?? tunnelFetch(),
      tunnelWaitMs: opts.tunnelWaitMs ?? 0,
      certWaitMs: 0,
      detectIp: async () => IP,
      panelCli: () => ({ status: 0, stdout: `${CODE}\n`, stderr: "" }),
    };
    return { fake, context, sleeps };
  }

  /** Panel dengan pintu IP, lalu cloudflared dipasang (tunnel masih tertutup). @param {string[]} [args] */
  async function installPanel(args = []) {
    installPanelBundle(env.paths);
    const { fake, context } = run();
    assert.equal(await main(["panel-deploy", "--ip", IP, ...args], context), 0, fake.logs.join("\n"));
    installCloudflared(env.paths);
  }

  /** @param {string[]} argv @param {Parameters<typeof run>[0]} [opts] */
  async function cli(argv, opts) {
    const r = run(opts);
    const code = await main(argv, r.context);
    return { code, logs: r.fake.logs, calls: r.fake.calls, sleeps: r.sleeps };
  }

  /** @param {object} state */
  function writeState(state) {
    fs.mkdirSync(path.dirname(env.paths.panelConfig), { recursive: true });
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ version: 3, ip: IP, ipOpen: false, domain: null, access: null, tunnel: false, ipTls: "acme", ...state }));
  }

  it("panel-tunnel on: tunnel siap => alamat + petunjuk; off => tertutup", async () => {
    await installPanel();
    const on = await cli(["panel-tunnel", "on"]);
    assert.equal(on.code, 0);
    assert.deepEqual(on.logs, [
      `Akses panel melalui tunnel aktif: https://${TUNNEL_HOST}`,
      "Belum dapat dibuka? Alamat baru terkadang memerlukan beberapa menit hingga sekitar 30 menit untuk aktif.",
      "Alamat ini dapat berubah. Lihat alamat terbaru: sudo shiplite panel-url",
    ]);
    assert.equal(readPanelState(env.paths)?.tunnel, true);
    const off = await cli(["panel-tunnel", "off"]);
    assert.equal(off.code, 0);
    assert.deepEqual(off.logs, ["Akses panel melalui tunnel dinonaktifkan."]);
    assert.equal(readPanelState(env.paths)?.tunnel, false);
  });

  it("panel-tunnel on: habis waktu 60 detik => peringatan, exit 0", async () => {
    await installPanel();
    const r = run({ fetch: offline });
    const { tunnelWaitMs: _limit, ...context } = r.context;
    assert.equal(await main(["panel-tunnel", "on"], context), 0);
    assert.deepEqual(r.fake.logs, ["! Tunnel belum tersambung. Periksa: sudo shiplite check"]);
    assert.equal(r.sleeps.reduce((a, b) => a + b, 0), 60_000);
  });

  it("panel-tunnel on saat Access aktif: tambahan peringatan Access", async () => {
    await installPanel(["--domain", "panel.example.com", "--access-team", "tim", "--access-aud", AUD]);
    const on = await cli(["panel-tunnel", "on"]);
    assert.equal(on.code, 0);
    assert.equal(
      on.logs.at(-1),
      "! Access aktif, tetapi tidak diperiksa pada akses melalui tunnel (kata sandi dan 2FA tetap wajib). Nonaktifkan dengan: sudo shiplite panel-tunnel off",
    );
  });

  it("panel-tunnel: argumen salah, cloudflared tidak ada", async () => {
    await installPanel();
    const bad = await cli(["panel-tunnel"]);
    assert.equal(bad.code, 1);
    assert.deepEqual(bad.logs, ["✗ pemakaian: sudo shiplite panel-tunnel on|off"]);
    fs.rmSync(env.paths.cloudflaredBin);
    const missing = await cli(["panel-tunnel", "on"]);
    assert.equal(missing.code, 1);
    assert.match(missing.logs.join("\n"), /^✗ cloudflared belum terpasang/);
  });

  it("panel-url: satu baris per pintu terbuka, kolom rata, lalu cadangan; hanya membaca", async () => {
    writeState({ ipOpen: true, domain: "panel.example.com", tunnel: true });
    const all = await cli(["panel-url"]);
    assert.equal(all.code, 0);
    assert.deepEqual(all.logs, [
      "Domain     https://panel.example.com",
      `Tunnel     https://${TUNNEL_HOST}`,
      `IP         https://${IP}`,
      `Cadangan   ${SSH}`,
    ]);
    assert.deepEqual(all.calls, []);

    for (const fetch of [offline, tunnelFetch(false)]) {
      const down = await cli(["panel-url"], { fetch });
      assert.equal(down.code, 0);
      assert.equal(down.logs[1], "Tunnel     tidak berjalan (periksa: sudo shiplite check)");
      assert.deepEqual(down.sleeps, []);
    }
  });

  it("panel-url: tanpa pintu; user dan IP kosong diganti placeholder; panel belum dipasang ditolak", async () => {
    writeState({ ip: null });
    for (const environment of [{}, { SUDO_USER: "" }, { SUDO_USER: "root" }]) {
      const none = await cli(["panel-url"], { env: environment });
      assert.equal(none.code, 0);
      assert.deepEqual(none.logs, [
        "Tidak ada akses panel yang aktif.",
        "Cadangan   ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>  lalu buka http://localhost:4600",
      ]);
    }
    fs.rmSync(env.paths.panelConfig);
    const gone = await cli(["panel-url"]);
    assert.equal(gone.code, 1);
    assert.deepEqual(gone.logs, ["✗ panel belum dipasang: sudo shiplite panel-deploy"]);
  });

  it("panel-url --motd: paling banyak satu baris, selalu exit 0", async () => {
    /** @type {[object, typeof fetch | undefined, string[]][]} */
    const cases = [
      [{ tunnel: true, ipOpen: true, domain: "panel.example.com" }, undefined, [`Panel: https://${TUNNEL_HOST}`]],
      [{ tunnel: true, ipOpen: true }, tunnelFetch(false), ["! Tunnel panel tidak berjalan. Periksa: sudo shiplite check"]],
      [{ tunnel: true }, offline, ["! Tunnel panel tidak berjalan. Periksa: sudo shiplite check"]],
      [{ ipOpen: true, domain: "panel.example.com" }, undefined, ["Panel: https://panel.example.com"]],
      [{ ipOpen: true }, undefined, [`Panel: https://${IP}`]],
      [{}, undefined, []],
    ];
    for (const [state, fetch, expected] of cases) {
      writeState(state);
      const r = await cli(["panel-url", "--motd"], { fetch });
      assert.equal(r.code, 0);
      assert.deepEqual(r.logs, expected, JSON.stringify(state));
      assert.deepEqual(r.calls, []);
      assert.deepEqual(r.sleeps, []);
    }
    for (const content of ["{rusak", null]) {
      if (content === null) fs.rmSync(env.paths.panelConfig);
      else fs.writeFileSync(env.paths.panelConfig, content);
      const r = await cli(["panel-url", "--motd"]);
      assert.equal(r.code, 0);
      assert.deepEqual(r.logs, []);
    }
  });

  it("panel-setup-code saat tunnel terbuka: alamat tunnel, kode, cadangan (didahulukan dari IP dan domain)", async () => {
    await installPanel(["--domain", "panel.example.com"]);
    await cli(["panel-tunnel", "on"]);
    const r = await cli(["panel-setup-code"]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.logs, [
      `Panel      https://${TUNNEL_HOST}`,
      "Kode setup 7KQM-2XPA (berlaku 60 menit)",
      "Belum dapat dibuka? Alamat baru terkadang memerlukan beberapa menit hingga sekitar 30 menit untuk aktif.",
      "Alamat ini dapat berubah. Lihat alamat terbaru: sudo shiplite panel-url",
      `Cadangan   ${SSH}`,
    ]);
    assert.deepEqual(r.sleeps, []);
  });

  it("panel-setup-code saat tunnel terbuka tapi belum tersambung: tunggu maks 60 detik, kode tetap dicetak", async () => {
    await installPanel();
    await cli(["panel-tunnel", "on"]);
    const r = run({ fetch: offline });
    const { tunnelWaitMs: _limit, ...context } = r.context;
    assert.equal(await main(["panel-setup-code"], context), 0);
    assert.equal(r.sleeps.reduce((a, b) => a + b, 0), 60_000);
    assert.deepEqual(r.fake.logs, [
      "! Tunnel panel belum tersambung. Periksa: sudo shiplite check",
      "Kode setup 7KQM-2XPA (berlaku 60 menit)",
      "Alamat ini dapat berubah. Lihat alamat terbaru: sudo shiplite panel-url",
      `Cadangan   ${SSH}`,
    ]);
  });

  it("panel-setup-code saat pintu IP terbuka tapi IP tidak diketahui: sebab yang benar, kode, cadangan; domain didahulukan", async () => {
    await installPanel();
    writeState({ ip: null, ipOpen: true });
    const r = await cli(["panel-setup-code"]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.logs, [
      "! IP publik tidak diketahui, sehingga akses melalui alamat IP belum dapat digunakan. Masuk melalui SSH tunnel:",
      "Kode setup 7KQM-2XPA (berlaku 60 menit)",
      "Cadangan   ssh -L 4600:127.0.0.1:4600 budi@<ip-server>  lalu buka http://localhost:4600",
    ]);
    assert.deepEqual(r.sleeps, []);
    writeState({ ip: null, ipOpen: true, domain: "panel.example.com" });
    assert.deepEqual((await cli(["panel-setup-code"])).logs, ["Buka https://panel.example.com — kode setup: 7KQM-2XPA (berlaku 60 menit)"]);
  });

  it("panel-user: alamat dipilih dari domain, lalu tunnel hidup, IP terbuka, localhost", async () => {
    /** @type {[object, typeof fetch | undefined, string][]} */
    const cases = [
      [{ tunnel: true, ipOpen: true, domain: "panel.example.com" }, undefined, "https://panel.example.com"],
      [{ tunnel: true, ipOpen: true }, undefined, `https://${TUNNEL_HOST}`],
      [{ tunnel: true, ipOpen: true }, tunnelFetch(false), `https://${IP}`],
      [{ tunnel: true }, offline, "http://localhost:4600"],
      [{ ipOpen: true }, undefined, `https://${IP}`],
      [{}, undefined, "http://localhost:4600"],
    ];
    for (const [state, fetch, url] of cases) {
      writeState(state);
      const r = await cli(["panel-user", "add", "budi"], { fetch });
      assert.equal(r.code, 0);
      assert.deepEqual(r.logs, [`Kode untuk budi: 7KQM-2XPA (berlaku 60 menit). Buka ${url}/setup`], JSON.stringify(state));
      assert.deepEqual(r.sleeps, []);
    }
  });

  it("bantuan memuat panel-tunnel dan panel-url", async () => {
    const help = await cli(["help"]);
    assert.match(help.logs.join("\n"), /panel-tunnel on\|off/);
    assert.match(help.logs.join("\n"), /panel-url \[--motd\]/);
  });
});

describe("spaces in the terminal", () => {
  let toko = "";
  beforeEach(async () => {
    toko = (await createSpace(ctx().context, { name: "Toko Budi", limits: null })).id;
  });

  /** systemd here knows every unit: enabled and active. @param {string} [answer] typed at every question */
  function terminal(answer = "") {
    const fake = fakeSystem({ runHook: (cmd, args) => (cmd === "systemctl" && args[0] === "is-enabled" ? { status: 0, stdout: "enabled\n", stderr: "" } : undefined) });
    return { fake, context: { paths: env.paths, sys: fake.sys, ask: async () => answer } };
  }
  /** @param {string[]} argv @param {string} [answer] @param {object} [more] */
  async function run(argv, answer, more = {}) {
    const { fake, context } = terminal(answer);
    const code = await main(argv, { ...context, ...more });
    return { code, text: fake.logs.join("\n"), calls: fake.calls };
  }
  /** An app that runs. @param {string} name @param {number} port @param {string} [space] */
  async function install(name, port, space) {
    assert.equal((await run(["register", name, ...(space === undefined ? [] : ["--space", space])])).code, 0);
    const archive = makeArchive(env.root, nodeManifest(name, { port, domains: [`${name}.example.com`] }), NODE_FILES);
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name, sha: "abcdef1", archive, stableMs: 0 });
  }
  const spaceNamed = (/** @type {string} */ name) => readSpaces(env.paths).find((space) => space.name === name);

  it("list has the column RUANG only when there are several spaces", async () => {
    await run(["register", "words"]);
    await run(["register", "kedai", "--space", "toko budi"]);
    installPanelBundle(env.paths);
    await main(["panel-deploy", "--ip", "203.0.113.10"], { paths: env.paths, sys: fakeSystem().sys, env: {}, detectIp: async () => "203.0.113.10" });
    const { text } = await run(["list"]);
    assert.match(text, /^APP\s+RUANG\s+TIPE/m);
    assert.match(text, /^kedai\s+Toko Budi\s+-/m);
    assert.match(text, /^words\s+Utama\s+-/m);
    assert.match(text, /^panel\s+-\s+node/m);
    const json = JSON.parse((await run(["list", "--json"])).text);
    assert.deepEqual(json.map((/** @type {any} */ app) => app.space), [toko, null, "main"]);

    fs.rmSync(env.paths.spaces);
    fs.writeFileSync(appPaths(env.paths, "kedai").registration, "{}");
    const single = await run(["list"]);
    assert.doesNotMatch(single.text, /RUANG/);
    assert.ok(!("space" in JSON.parse((await run(["list", "--json"])).text)[0]));
  });

  it("list still shows the apps when a space, or the list of spaces, cannot be read", async () => {
    await run(["register", "words"]);
    fs.writeFileSync(appPaths(env.paths, "words").registration, JSON.stringify({ space: "szzzzz" }));
    assert.match((await run(["list"])).text, /^words\s+\?\s+-/m);
    fs.writeFileSync(env.paths.spaces, "{");
    const { code, text } = await run(["list"]);
    assert.equal(code, 0);
    assert.match(text, /^words /m);
    assert.match(text, /^! daftar ruang rusak/m);
  });

  it("space add, rename, limit and list", async () => {
    const added = await run(["space", "add", "Sari"]);
    assert.equal(added.code, 0);
    const sari = spaceNamed("Sari");
    assert.equal(sari?.limits, null);
    assert.match(added.text, new RegExp(`^✓ Ruang "Sari" dibuat \\(id ${sari?.id}\\), tanpa batas RAM dan disk\\.$`, "m"));
    assert.ok(added.text.includes(`panel-user add <nama> member ${sari?.id}`));
    assert.ok(added.calls.some((call) => call.startsWith("logger -t shiplite -- [cli] space-create")));
    assert.ok(fs.existsSync(path.join(env.paths.systemdDir, sliceName(sari?.id ?? ""))));

    assert.equal((await run(["space", "rename", "sari", "Warung Sari"])).code, 0);
    assert.equal(spaceNamed("Warung Sari")?.id, sari?.id);

    assert.equal((await run(["space", "limit", "Warung Sari", "--ram", "512", "--disk", "2048"])).code, 0);
    assert.deepEqual(spaceNamed("Warung Sari")?.limits, { memoryMb: 512, diskMb: 2048 });
    const slice = () => fs.readFileSync(path.join(env.paths.systemdDir, sliceName(sari?.id ?? "")), "utf8");
    assert.match(slice(), /^MemoryMax=512M$/m);
    assert.match((await run(["space", "list"])).text, /^Warung Sari\s+s\w{5}\s+aktif\s+- dari 512 MB\s+- dari 2048 MB\s+-$/m);

    assert.equal((await run(["space", "limit", sari?.id ?? "", "--no-limit"])).code, 0);
    assert.equal(spaceNamed("Warung Sari")?.limits, null);
    assert.doesNotMatch(slice(), /MemoryMax/);
  });

  it("space list names the apps, frozen spaces, and apps without a space", async () => {
    await install("kedai", 4301, toko);
    await run(["register", "words"]);
    assert.equal((await run(["space", "freeze", "Toko Budi"])).code, 0);
    fs.writeFileSync(appPaths(env.paths, "words").registration, JSON.stringify({ space: "szzzzz" }));
    const { code, text } = await run(["space", "list"]);
    assert.equal(code, 0);
    assert.match(text, /^RUANG\s+ID\s+STATUS\s+RAM\s+DISK\s+APLIKASI$/m);
    assert.match(text, /^Utama\s+main\s+aktif\s+-\s+-\s+-$/m);
    assert.match(text, new RegExp(`^Toko Budi\\s+${toko}\\s+dibekukan\\s.*\\skedai$`, "m"));
    assert.match(text, /^! ruang aplikasi "words" tidak dapat ditentukan/m);

    const { fake, context } = terminal();
    const silent = { ...fake.sys, run: (/** @type {string} */ cmd, /** @type {string[]} */ args) => (args[0] === "show" ? { status: 1, stdout: "", stderr: "" } : fake.sys.run(cmd, args)) };
    assert.equal(await main(["space", "list"], { ...context, sys: silent }), 0);
    assert.match(fake.logs.join("\n"), new RegExp(`^Toko Budi\\s+${toko}\\s+dibekukan\\s+-\\s[^]*systemd tidak menjawab`, "m"));
  });

  it("refuses a quota that is not complete, and forms it does not know, without changing anything", async () => {
    const before = fs.readFileSync(env.paths.spaces, "utf8");
    for (const args of [
      ["limit", "Toko Budi"],
      ["limit", "Toko Budi", "--ram", "512"],
      ["limit", "Toko Budi", "--disk", "2048"],
      ["limit", "Toko Budi", "--ram", "512", "--disk", "2048", "--no-limit"],
      ["limit", "Toko Budi", "--ram", "512M", "--disk", "2048"],
      ["limit", "Toko Budi", "--ram", "1", "--disk", "2048"],
      ["limit", "Tidak Ada", "--no-limit"],
      ["add"],
      ["add", "Toko", "Sari"],
      ["add", "Toko Budi"],
      ["rename", "Toko Budi"],
      ["remove", "Toko Budi", "--purge"],
      ["freeze", "main"],
      ["hapus", "Toko Budi"],
      ["measure"],
      [],
    ]) {
      const { code, text } = await run(["space", ...args], "Toko Budi");
      assert.equal(code, 1, args.join(" "));
      assert.match(text, /✗ /, args.join(" "));
    }
    assert.equal(fs.readFileSync(env.paths.spaces, "utf8"), before);
  });

  it("freeze and unfreeze do what the jobs do", async () => {
    await install("kedai", 4301, toko);
    const frozen = await run(["space", "freeze", toko]);
    assert.equal(frozen.code, 0, frozen.text);
    assert.equal(spaceNamed("Toko Budi")?.frozen, true);
    assert.match(frozen.text, /✓ kedai dihentikan/);
    assert.ok(frozen.calls.some((call) => call.startsWith(`logger -t shiplite -- [cli] space-freeze ${toko}`)));
    assert.equal((await run(["restart", "kedai"])).code, 1);
    assert.equal((await run(["space", "unfreeze", "Toko Budi"])).code, 0);
    assert.equal(spaceNamed("Toko Budi")?.frozen, false);
  });

  it("freezes beside a heavy job of the panel, but not beside other work on that space", async () => {
    const { context } = terminal();
    await startJob(context, { type: "backup-now", target: null, space: "main", actor: "budi" });
    const { id: other } = await createSpace(context, { name: "Kafe", limits: null });
    const elsewhere = await startJob(context, { type: "space-freeze", target: null, actor: "budi", args: { space: other } });
    const work = await startJob(context, { type: "space-freeze", target: null, actor: "budi", args: { space: toko } });
    const refused = await run(["space", "freeze", toko]);
    assert.equal(refused.code, 1);
    assert.match(refused.text, /Pekerjaan lain sedang berjalan: space-freeze Toko Budi/);
    assert.equal(elsewhere.status, "running");
    assert.equal(spaceNamed("Toko Budi")?.frozen, false);
    fs.rmSync(path.join(env.paths.jobs, work.id), { recursive: true });
    const { code, text } = await run(["space", "freeze", toko]);
    assert.equal(code, 0, text);
    assert.equal(spaceNamed("Toko Budi")?.frozen, true);
  });

  /**
   * Run a command that has to wait for the lock of the app kedai, and do something meanwhile.
   * @param {string[]} argv @param {string} answer
   * @param {(context: ReturnType<typeof terminal>["context"]) => Promise<void>} meanwhile
   */
  async function during(argv, answer, meanwhile) {
    const { fake, context } = terminal(answer);
    const release = holdLock(appPaths(env.paths, "kedai").lock, "restart");
    let waited = 0;
    const sleep = async () => {
      waited += 1;
      if (waited > 1) return;
      try {
        await meanwhile(terminal().context);
      } finally {
        release();
      }
    };
    const code = await main(argv, { ...context, sys: { ...fake.sys, sleep } });
    assert.ok(waited > 0, "it had to wait");
    return { code, text: fake.logs.join("\n") };
  }
  const command = (/** @type {string} */ target) => ({ type: /** @type {const} */ ("app-exec"), target, actor: "budi", args: { command: "node -v" } });

  it("work on a space holds up only the jobs that a job of the panel would", async () => {
    await install("kedai", 4301, toko);
    await install("words", 4302);
    const { id: other } = await createSpace(terminal().context, { name: "Kafe", limits: null });
    for (const [argv, name] of /** @type {[string[], string][]} */ ([
      [["space", "freeze", toko], "space-freeze"],
      [["space", "unfreeze", toko], "space-unfreeze"],
      [["space", "remove", toko, "--without-backup"], "space-remove"],
    ])) {
      const { code, text } = await during(argv, "Toko Budi", async (context) => {
        const started = await startJob(context, command("words"));
        assert.equal(started.status, "running", name);
        await assert.rejects(startJob(context, command("kedai")), DeployError, name);
        const again = startJob(context, { type: "space-freeze", target: null, actor: "budi", args: { space: toko } });
        await assert.rejects(again, new RegExp(`Pekerjaan lain sedang berjalan: ${name} Toko Budi`));
        const elsewhere = await startJob(context, { type: "space-freeze", target: null, actor: "budi", args: { space: other } });
        assert.equal(elsewhere.status, "running", name);
        fs.rmSync(path.join(env.paths.jobs, elsewhere.id), { recursive: true });
        const mine = listJobs(context, [null]).find(({ type }) => type === name);
        assert.deepEqual([mine?.type, mine?.target, mine?.status, mine?.actor], [name, "Toko Budi", "running", "terminal"]);
        assert.ok(!listJobs(context, ["main"]).some(({ type }) => type === name));
        // Long work has no unit, and still runs after the time a unit has to start.
        const { sys } = fakeSystem({ activeState: () => "inactive" });
        const later = { ...context, sys: { ...sys, now: () => new Date(Date.parse(mine?.startedAt ?? "") + 60 * 60_000) } };
        assert.equal(listJobs(later, [null]).find(({ id }) => id === mine?.id)?.status, "running");
        // The command ends, so that it is not in the way of the next round.
        fs.rmSync(path.join(env.paths.jobs, started.id), { recursive: true });
      });
      assert.equal(code, 0, text);
      assert.equal(listJobs(terminal().context, [null]).find(({ type }) => type === name)?.status, "ok");
    }
  });

  it("a command of the same space is in the way of removing it, one of another space is not", async () => {
    await install("kedai", 4301, toko);
    await install("words", 4302);
    const { context } = terminal();
    await startJob(context, command("words"));
    const started = await startJob(context, command("kedai"));
    const remove = ["space", "remove", toko, "--without-backup"];
    const { code, text } = await run(remove, "Toko Budi");
    assert.equal(code, 1);
    assert.match(text, /Pekerjaan lain sedang berjalan: app-exec kedai/);
    assert.equal(spaceOf(env.paths, "kedai"), toko);
    fs.rmSync(path.join(env.paths.jobs, started.id), { recursive: true });
    assert.equal((await run(remove, "Toko Budi")).code, 0);
  });

  it("a cause is for the terminal and the journal, not for the log that managers read", async () => {
    await install("kedai", 4301, toko);
    const { fake, context } = terminal();
    const answer = fake.sys.run;
    const run = (/** @type {Parameters<typeof answer>} */ ...[cmd, args, opts]) =>
      cmd === "systemctl" && args[0] === "disable" ? { status: 1, stdout: "", stderr: "SEBAB-RINCI" } : answer(cmd, args, opts);
    assert.equal(await main(["space", "freeze", toko], { ...context, sys: { ...fake.sys, run } }), 1);
    // The name of the job and the id of the space are for the journal only.
    assert.match(fake.logs.join("\n"), /^kedai: systemctl disable .*[^]*SEBAB-RINCI/m);
    assert.doesNotMatch(fake.logs.join("\n"), new RegExp(`space-freeze|${toko}`));
    assert.ok(fake.calls.some((call) => call.startsWith(`logger -t shiplite -- [cli] space-freeze ${toko}: kedai:`) && call.includes("SEBAB-RINCI")), fake.calls.join("\n"));
    const [job] = listJobs(context, [null]);
    assert.equal(job?.status, "failed");
    const { text } = readJob(context, job?.id ?? "");
    assert.match(text, /kedai sudah berhenti, tetapi pembekuannya belum selesai/);
    assert.doesNotMatch(text + job?.error, /SEBAB-RINCI/);
  });

  it("the log of the work is in the job list, and a terminal that was closed holds up nothing", async () => {
    await install("kedai", 4301, toko);
    assert.equal((await run(["space", "freeze", toko])).code, 0);
    const { context } = terminal();
    const [job] = listJobs(context, [null]);
    const id = job?.id ?? "";
    assert.match(readJob(context, id).text, /✓ kedai dihentikan/);

    // As left by a process that was killed: first one that is gone, then its number in use by another process.
    const file = path.join(env.paths.jobs, id, "job.json");
    const record = { ...JSON.parse(fs.readFileSync(file, "utf8")), status: "running", finishedAt: null };
    const gone = spawnSync("true").pid;
    for (const owner of [{ pid: gone, start: 1 }, { pid: process.pid, start: 1 }]) {
      fs.writeFileSync(file, JSON.stringify({ ...record, owner }));
      assert.equal(listJobs(context, [null]).find((other) => other.id === id)?.status, "lost");
      fs.writeFileSync(file, JSON.stringify({ ...record, owner }));
      assert.equal((await run(["space", "freeze", toko])).code, 0);
    }
  });

  it("space domain allow and disallow", async () => {
    assert.equal((await run(["space", "domain", "allow", "Toko Budi", "blog.example.com"])).code, 0);
    assert.deepEqual(allowedDomains(env.paths, toko), ["blog.example.com"]);
    assert.equal((await run(["space", "domain", "disallow", toko, "blog.example.com"])).code, 0);
    assert.deepEqual(allowedDomains(env.paths, toko), []);
    for (const argv of [["allow", toko], ["izinkan", toko, "blog.example.com"], ["allow", toko, "https://blog.example.com"], ["allow", "Tidak Ada", "blog.example.com"]]) {
      assert.equal((await run(["space", "domain", ...argv])).code, 1, argv.join(" "));
    }
  });

  it("exec refuses an option before the name of the app", async () => {
    await install("words", 4302);
    for (const argv of [["--space", "words", "ls"], ["--space", "main", "words", "ls"], ["-x", "words", "ls"]]) {
      const { code, text } = await run(["exec", ...argv]);
      assert.equal(code, 1);
      assert.match(text, /^✗ .*nama aplikasi.*lebih dahulu/m);
    }
  });

  it("remove says what goes and what stays, and wants the name of the space", async () => {
    await install("kedai", 4301, toko);
    await install("words", 4302);
    const refused = await run(["space", "remove", "Toko Budi"], toko);
    assert.equal(refused.code, 1);
    assert.match(refused.text, /HAPUS ruang "Toko Budi"/);
    assert.match(refused.text, /kedai/);
    assert.match(refused.text, /Tidak dihapus: .*penyimpanan/);
    assert.match(refused.text, /konfirmasi tidak cocok; tidak ada yang dihapus/);
    assert.deepEqual([spaceNamed("Toko Budi")?.frozen, isRegistered(env.paths, "kedai")], [false, true]);
    assert.doesNotMatch(refused.text, /[Dd]atabase/);

    const own = { paths: spacePaths(env.paths, toko), sys: fakeSystem().sys };
    const connection = { engine: /** @type {const} */ ("postgres"), host: "127.0.0.1", port: 5432, database: "toko", user: "u_aaaabbbbcccc", password: "x".repeat(32), tls: /** @type {const} */ ("off"), ca: null, options: "" };
    const record = { id: "dtoko0001", name: "gudang", origin: /** @type {const} */ ("created"), connection, backup: true, connectionLimit: 15, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [], pending: null };
    await updateDatabases(own, () => [record, { ...record, id: "dluar0001", name: "luar", origin: "connected", connection: { ...connection, database: "luar", host: "db.example.test" }, backup: false, connectionLimit: null }]);
    const named = await run(["space", "remove", "Toko Budi"], "salah");
    assert.match(named.text, /^Dihapus: .*database gudang beserta isinya dan database sebelumnya/m);
    assert.match(named.text, /^Dicadangkan lebih dahulu: database gudang\.$/m);
    assert.match(named.text, /^Tidak dihapus: .*isi database yang dihubungkan \(luar\)/m);
    assert.doesNotMatch((await run(["space", "remove", "Toko Budi", "--without-backup"], "salah")).text, /Dicadangkan lebih dahulu/);
    await updateDatabases(own, () => []);

    // Its variables would be lost: there is no storage.
    fs.writeFileSync(appPaths(env.paths, "kedai").env, "A=satu\n");
    const kept = await run(["space", "remove", "Toko Budi"], "Toko Budi");
    assert.equal(kept.code, 1);
    assert.match(kept.text, /--without-backup/);
    assert.equal(isRegistered(env.paths, "kedai"), true);

    await startAndFinishJob();
    const removed = await run(["space", "remove", "Toko Budi", "--without-backup"], "Toko Budi");
    assert.equal(removed.code, 0, removed.text);
    assert.equal(spaceNamed("Toko Budi"), undefined);
    assert.deepEqual([fs.existsSync(appPaths(env.paths, "kedai").dir), isRegistered(env.paths, "words")], [false, true]);
    const jobs = listJobs(terminal().context);
    assert.ok(!jobs.some(({ id }) => id === "20261124100000-abcdef"), "the log of its commands may hold its data");
    assert.deepEqual(jobs.map(({ type, space, status }) => [type, space, status]).sort(), [["space-remove", null, "failed"], ["space-remove", null, "ok"]]);
  });

  /** A job of the space, as the panel would leave it. */
  async function startAndFinishJob() {
    const id = "20261124100000-abcdef";
    fs.mkdirSync(path.join(env.paths.jobs, id), { recursive: true });
    const record = { id, type: "backup-now", target: null, space: toko, actor: "budi", startedAt: "2026-11-24T10:00:00.000Z", finishedAt: "2026-11-24T10:01:00.000Z", status: "ok", error: null, args: {} };
    fs.writeFileSync(path.join(env.paths.jobs, id, "job.json"), JSON.stringify(record));
  }

  it("move shows the consequences once, and wants the name of the app", async () => {
    await install("kedai", 4301, toko);
    const refused = await run(["space", "move", "kedai", "utama"], "ya");
    assert.equal(refused.code, 1);
    assert.match(refused.text, /dapat dilihat anggota ruang tujuan/);
    assert.equal(spaceOf(env.paths, "kedai"), toko);
    const moved = await run(["space", "move", "kedai", "utama"], "kedai");
    assert.equal(moved.code, 0, moved.text);
    assert.equal(spaceOf(env.paths, "kedai"), "main");
    assert.equal(moved.text.split("dapat dilihat anggota ruang tujuan").length, 2);
    assert.ok(moved.calls.some((call) => call.endsWith(`app-move kedai: ${toko} → main`)));
    assert.equal((await run(["space", "move", "kedai", "main"], "kedai")).code, 1);

    // Stopped after the owner was written: the same command finishes it, as `periksa` says.
    const file = appPaths(env.paths, "kedai").registration;
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), moving_from: toko }));
    assert.match((await run(["check"], "", { fetch: tunnelFetch(false), detectIp: async () => "203.0.113.10" })).text, /sudo shiplite space move kedai main/);
    const finished = await run(["space", "move", "kedai", "main"], "kedai");
    assert.equal(finished.code, 0, finished.text);
    assert.ok(finished.calls.some((call) => call.endsWith(`app-move kedai: ${toko} → main`)));
    assert.equal(movingFrom(env.paths, "kedai"), null);
  });

  it("--space: connections are stored for that space, by name or id", async () => {
    const cloudflare = fakeCloudflare();
    const dns = await run(["dns-setup", "--ip", "203.0.113.10", "--space", "Toko Budi"], "", { readSecret: async () => "token-toko", cloudflare: cloudflare.factory });
    assert.equal(dns.code, 0, dns.text);
    assert.equal(readDnsConfig(spacePaths(env.paths, toko))?.apiToken, "token-toko");
    assert.equal(readDnsConfig(env.paths), null);
    assert.ok(dns.text.includes(`dns-sync --space ${toko}`));
    const status = await run(["dns-status", "--space", toko], "", { cloudflare: cloudflare.factory });
    assert.equal(status.code, 0, status.text);
    assert.equal((await run(["dns-status"], "", { cloudflare: cloudflare.factory })).code, 1, "main has none");

    /** @type {Map<string, Buffer>} */
    const objects = new Map();
    const s3 = () => withStreams({
      putObject: async (/** @type {string} */ key, /** @type {Buffer} */ data) => void objects.set(key, data),
      getObject: async (/** @type {string} */ key) => objects.get(key),
      deleteObject: async (/** @type {string} */ key) => void objects.delete(key),
      listObjects: async (/** @type {string} */ prefix) => [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, { length }]) => ({ key, size: length, lastModified: "" })),
    });
    const answers = ["https://s3.example.com", "example-backup", "AKIA0123456789ABCDEF", "SUDAH"];
    const backup = await run(["backup-setup", "--space", toko], "", { s3, ask: async () => answers.shift() ?? "", readSecret: async () => "contohkuncirahasiauji" });
    assert.equal(backup.code, 0, backup.text);
    assert.equal(readBackupConfig(spacePaths(env.paths, toko))?.bucket, "example-backup");
    assert.equal(readBackupConfig(env.paths), null);
    assert.ok(backup.text.includes(`backup-now --space ${toko}`));
    assert.match((await run(["backup-status", "--space", toko])).text, /example-backup/);
    assert.match((await run(["backup-status"])).text, /Backup belum diatur/);
    assert.equal((await run(["backup-now", "--space", toko], "", { s3 })).code, 0);
    assert.equal((await run(["backup-now"], "", { s3 })).code, 1, "without --space it is about main");
    assert.equal((await run(["backup-run", "--space", "main"], "", { s3 })).code, 0, "at night missing storage is no error");
  });

  it("--space: an app of another space is refused; without it an app is in its own space", async () => {
    await install("kedai", 4301, toko);
    await install("words", 4302);
    for (const argv of [["register", "kedai", "--rotate-key"], ["dns-sync", "kedai"], ["backup-now", "kedai"], ["backup-list", "kedai"], ["backup-verify", "kedai"], ["backup-restore", "kedai"], ["github-link", "kedai", "contoh/kedai"]]) {
      const { code, text } = await run([...argv, "--space", "main"], "kedai");
      assert.equal(code, 1, argv.join(" "));
      assert.match(text, /^✗ aplikasi "kedai" tidak berada di ruang "Utama"/m, argv.join(" "));
    }
    assert.equal((await run(["register", "kedai", "--rotate-key", "--space", toko])).code, 0);
    assert.equal((await run(["register", "kedai", "--rotate-key"])).code, 0);
  });

  it("--space on dns-manual keeps to the domains of that space", async () => {
    await install("words", 4302);
    assert.equal((await run(["dns-manual", "words.example.com", "--space", toko])).code, 1);
    assert.equal((await run(["dns-manual", "kedai.example.org", "--space", toko])).code, 0);
    assert.equal(modeSpaces({ paths: env.paths })("kedai.example.org"), toko);
    assert.ok((await run(["dns-auto", "kedai.example.org"])).text.includes(`dns-sync --space ${toko}`));
  });

  it("--space is never ignored", async () => {
    await run(["register", "words"]);
    for (const argv of [
      ["register", "baru", "--space"],
      ["register", "baru", "--space", "--rotate-key"],
      ["register", "baru", "--space", "Tidak Ada"],
      ["register", "baru", `--space=${toko}`],
      ["register", "baru", "--space", toko, "--space", "main"],
      ["env", "words", "--keys", "--space", toko],
      ["remove", "words", "--space", toko],
    ]) {
      const { code, text } = await run(argv, "words");
      assert.equal(code, 1, argv.join(" "));
      assert.match(text, /^✗ .*(--space|ruang)/m, argv.join(" "));
    }
    assert.deepEqual(listAppNames(env.paths), ["words"]);
  });

  it("a name that is the id of another space is refused", async () => {
    await run(["space", "add", toko]);
    const { code, text } = await run(["register", "baru", "--space", toko]);
    assert.equal(code, 1);
    assert.match(text, /dua ruang/);
    assert.equal((await run(["register", "baru", "--space", "Toko Budi"])).code, 0);
  });

  it("panel-user add with a role gives the panel the id of the space", async () => {
    installPanelBundle(env.paths);
    await main(["panel-deploy", "--ip", "203.0.113.10"], { paths: env.paths, sys: fakeSystem().sys, env: {}, detectIp: async () => "203.0.113.10" });
    /** @type {string[][]} */
    const asked = [];
    const panelCli = (/** @type {string[]} */ args) => {
      asked.push(args);
      return { status: 0, stdout: `${JSON.stringify({ code: "7KQM-2XPA", expiresAt: "x", username: "sari" })}\n`, stderr: "" };
    };
    assert.equal((await run(["panel-user", "add", "sari", "member", "Toko Budi"], "", { panelCli })).code, 0);
    assert.equal((await run(["panel-user", "add", "sari", "manager"], "", { panelCli })).code, 0);
    assert.deepEqual(asked, [["add", "sari", "member", toko], ["add", "sari", "manager"]]);
    for (const more of [["member"], ["member", "Tidak Ada"], ["manager", toko], ["anggota", toko], ["member", toko, "lagi"]]) {
      assert.equal((await run(["panel-user", "add", "sari", ...more], "", { panelCli })).code, 1, more.join(" "));
    }
    assert.equal((await run(["panel-user", "reset", "sari", "manager"], "", { panelCli })).code, 1);
    assert.equal(asked.length, 2);
  });

  it("the help names every form, and not the internal one", () => {
    for (const word of ["space list", "space add", "space rename", "space limit", "--no-limit", "space freeze", "space unfreeze", "space remove", "--without-backup", "space move", "space sync", "space domain allow | disallow", "--space <ruang>", "member <ruang>"]) {
      assert.ok(USAGE.includes(word), word);
    }
    assert.doesNotMatch(USAGE, /measure/);
  });
});

describe("the panel service", () => {
  it("starts with a small young generation, also after an update of a panel from 0.5", async () => {
    const flag = "--max-semi-space-size=1";
    const service = () => {
      const { dropInDir } = appPaths(env.paths, "panel");
      return fs.readdirSync(dropInDir).map((file) => fs.readFileSync(path.join(dropInDir, file), "utf8")).join("\n");
    };
    installPanelBundle(env.paths);
    const template = path.join(env.paths.panelBundle, "deploy.template.json");
    const now = fs.readFileSync(template, "utf8");
    const old = JSON.parse(now);
    old.start = old.start.filter((/** @type {string} */ part) => part !== flag);
    fs.writeFileSync(template, JSON.stringify(old));
    const context = () => ({ paths: env.paths, sys: fakeSystem().sys, env: {}, detectIp: async () => "203.0.113.10" });
    assert.equal(await main(["panel-deploy", "--ip", "203.0.113.10"], context()), 0);
    assert.ok(!service().includes(flag));
    fs.writeFileSync(template, now);
    assert.equal(await main(["panel-deploy"], context()), 0);
    assert.match(service(), new RegExp(`^ExecStart=.*/node .*${flag} .*dist/index\\.js$`, "m"));
  });
});
