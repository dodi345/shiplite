// @ts-check
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import { main } from "../lib/cli.js";
import { DeployError, deploy, KEEP_RELEASES, keepLog, receivePackage, releaseName, restartApp, rollback, writePhpFiles } from "../lib/deploy.js";
import { writeDnsConfig } from "../lib/dns.js";
import { RULES } from "../lib/failure-rules.js";
import { openFailure, readFailures } from "../lib/failures.js";
import { lockHolder } from "../lib/lock.js";
import { PHP_INI, PHP_SERVE, phpFiles } from "../lib/php.js";
import { appPaths, createAppAccount, readActiveManifest, readState, writeAppOrigin } from "../lib/registry.js";
import { createSpace, updateSpace } from "../lib/spaces.js";
import { realRun } from "../lib/system.js";
import {
  createTestEnv,
  fakeApt,
  fakeCloudflare,
  BINARY_FILES,
  binaryManifest,
  fakeProcesses,
  fakeSystem,
  holdLock,
  makeArchive,
  NODE_FILES,
  nodeManifest,
  PHP_FILES,
  phpManifest,
  PYTHON_FILES,
  pythonManifest,
  exampleZoneRecords,
} from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
const SHA1 = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0";
const SHA2 = "b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1";

beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

/**
 * @param {string} name
 * @param {string} [envText]
 */
async function register(name, envText) {
  const { sys } = fakeSystem();
  assert.equal(await main(["register", name], { paths: env.paths, sys }), 0);
  if (envText !== undefined) fs.writeFileSync(appPaths(env.paths, name).env, envText);
}

/**
 * @param {string} name
 * @param {string} sha
 * @param {Record<string, unknown>} manifest
 * @param {ReturnType<typeof fakeSystem>} fake
 * @param {Record<string, string>} [files]
 */
function run(name, sha, manifest, fake, files = NODE_FILES) {
  const archive = makeArchive(env.root, manifest, files);
  return deploy({ paths: env.paths, sys: fake.sys, name, sha, archive, healthTimeoutMs: 5_000, stableMs: 0 });
}

describe("izin folder release (isolasi antaraplikasi)", () => {
  it("app service menutup folder release (root:app, 0750); situs statis membukanya untuk Caddy (0755); ganti tipe membalik", async () => {
    await register("words");
    const app = appPaths(env.paths, "words");
    // Baru terdaftar, belum ada release aktif: tertutup.
    assert.equal(fs.statSync(app.releases).mode & 0o777, 0o750);

    await run("words", SHA1, nodeManifest("words", { domains: ["words.example.com"] }), fakeSystem());
    assert.equal(fs.statSync(app.releases).mode & 0o777, 0o750, "service: tertutup");

    await run("words", "b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1", { name: "words", type: "static", domains: ["words.example.com"], package: ["index.html"], root: "." }, fakeSystem(), { "index.html": "<h1>hi</h1>" });
    assert.equal(fs.statSync(app.releases).mode & 0o777, 0o755, "statik: terbuka untuk Caddy");

    await run("words", "c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1b2", nodeManifest("words", { domains: ["words.example.com"] }), fakeSystem());
    assert.equal(fs.statSync(app.releases).mode & 0o777, 0o750, "kembali ke service: tertutup lagi");
  });

  it("a live static site with an unreadable deploy.json stays open to Caddy after a failed deployment", async () => {
    await register("situs");
    const app = appPaths(env.paths, "situs");
    const stat = { name: "situs", type: "static", domains: ["situs.example.com"], package: ["index.html"], root: "." };
    await run("situs", SHA1, stat, fakeSystem(), { "index.html": "<h1>hi</h1>" });
    assert.equal(fs.statSync(app.releases).mode & 0o777, 0o755);
    // The snapshot has no manifest then, so the type must come from the drop-in.
    fs.writeFileSync(path.join(app.current, "deploy.json"), "{rusak");
    await assert.rejects(
      run("situs", "b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1", stat, fakeSystem({ caddyValid: false }), { "index.html": "<h1>v2</h1>" }),
    );
    assert.equal(fs.statSync(app.releases).mode & 0o777, 0o755);
  });
});

describe("register (sudo shiplite register)", () => {
  it("membuat folder, .env 600, registrasi, dan key deploy yang dikunci ke app", async () => {
    const fake = fakeSystem();
    assert.equal(await main(["register", "words"], { paths: env.paths, sys: fake.sys }), 0);
    const app = appPaths(env.paths, "words");
    assert.ok(fs.existsSync(app.registration));
    assert.equal(fs.statSync(app.env).mode & 0o777, 0o600);
    assert.ok(fake.calls.some((c) => c.startsWith("useradd --system --user-group") && c.endsWith(" app-words")));
    const keys = fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8");
    assert.match(keys, /^restrict,command="\/usr\/local\/bin\/shiplite-deploy-ssh words" ssh-ed25519 \S+ deploy-words\n$/);
    const output = fake.logs.join("\n");
    assert.match(output, /BEGIN OPENSSH PRIVATE KEY/);
    assert.match(output, /DEPLOY_HOST_KEY = ssh-ed25519 \S+/);
    assert.match(output, /203\.0\.113\.10/);
  });

  it("daftar ulang ditolak; --rotate-key mengganti key lama tanpa menyentuh .env", async () => {
    await register("words", "TOKEN=x\n");
    const first = fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8");
    const fake = fakeSystem();
    assert.equal(await main(["register", "words"], { paths: env.paths, sys: fake.sys }), 1);
    assert.equal(await main(["register", "words", "--rotate-key"], { paths: env.paths, sys: fake.sys }), 0);
    const second = fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8");
    assert.notEqual(first, second);
    assert.equal(second.trim().split("\n").length, 1);
    assert.equal(fs.readFileSync(appPaths(env.paths, "words").env, "utf8"), "TOKEN=x\n");
  });
});

describe("shared folders inside other folders", () => {
  const NESTED = { shared: ["public/uploads", "data"], package: ["dist", "public"] };
  /** Everything below a folder; links are not followed. @param {string} dir */
  const below = (dir) => /** @type {string[]} */ (fs.readdirSync(dir, { recursive: true })).sort();

  it("the data is in shared/<the same path>; what is above it belongs to root, in shared/ and in the release", async () => {
    await register("words");
    const app = appPaths(env.paths, "words");
    const fake = fakeSystem();
    await run("words", SHA1, nodeManifest("words", { ...NESTED, shared: ["public/uploads", "web/a/b", "data"] }), fake, { ...NODE_FILES, "public/app.css": "css" });
    const release = fs.realpathSync(app.current);
    assert.equal(fs.readlinkSync(path.join(release, "public", "uploads")), "../../../shared/public/uploads");
    assert.equal(fs.readlinkSync(path.join(release, "web", "a", "b")), "../../../../shared/web/a/b");
    assert.equal(fs.readlinkSync(path.join(release, "data")), "../../shared/data");
    assert.equal(fs.readFileSync(path.join(release, "public", "app.css"), "utf8"), "css");
    for (const parent of ["web", "web/a"]) assert.equal(fs.statSync(path.join(release, parent)).mode & 0o777, 0o755);
    for (const folder of ["public/uploads", "web/a/b", "data"]) {
      assert.equal(fs.realpathSync(path.join(release, folder)), path.join(app.shared, folder));
      assert.ok(fake.calls.includes(`chown app-words:app-words ${path.join(app.shared, folder)}`), folder);
    }
    for (const parent of ["public", "web", "web/a"]) {
      assert.ok(fake.calls.includes(`chown root:app-words ${path.join(app.shared, parent)}`), parent);
      assert.equal(fs.statSync(path.join(app.shared, parent)).mode & 0o777, 0o750);
    }

    // The next deployment finds the same data.
    fs.writeFileSync(path.join(app.current, "public", "uploads", "foto.jpg"), "foto");
    await run("words", SHA2, nodeManifest("words", NESTED), fakeSystem(), { ...NODE_FILES, "public/app.css": "css" });
    assert.notEqual(fs.realpathSync(app.current), release);
    assert.equal(fs.readFileSync(path.join(app.current, "public", "uploads", "foto.jpg"), "utf8"), "foto");
  });

  it("a folder that only has files to keep or guard it is accepted: its subfolders are made, no file is copied, nothing changes", async () => {
    await register("words");
    const app = appPaths(env.paths, "words");
    const markers = {
      "public/uploads/.gitkeep": "", "public/uploads/.htaccess": "Deny from all", "public/uploads/2024/index.html": "<p>403</p>", "public/uploads/2024/01/.gitignore": "*",
      "public/uploads/avatars/README.md": "x", "public/uploads/avatars/web.config": "<x/>", "public/uploads/avatars/index.htm": "", "public/uploads/avatars/.keep": "", "data/.empty": "",
    };
    const manifest = nodeManifest("words", { ...NESTED, package: ["dist", "public", "data"] });
    await run("words", SHA1, manifest, fakeSystem(), { ...NODE_FILES, ...markers });
    assert.deepEqual(below(path.join(app.shared, "public")), ["uploads", "uploads/2024", "uploads/2024/01", "uploads/avatars"]);
    assert.deepEqual(below(path.join(app.shared, "data")), []);
    assert.ok(fs.lstatSync(path.join(app.current, "public", "uploads")).isSymbolicLink());
    assert.ok(fs.lstatSync(path.join(app.current, "data")).isSymbolicLink());

    const uploads = path.join(app.shared, "public", "uploads");
    fs.writeFileSync(path.join(uploads, "2024", "index.html"), "own");
    fs.chmodSync(path.join(uploads, "2024"), 0o700);
    fs.rmdirSync(path.join(uploads, "avatars"));
    fs.writeFileSync(path.join(uploads, "avatars"), "a file now");
    const fake = fakeSystem();
    await run("words", SHA2, manifest, fake, { ...NODE_FILES, ...markers });
    assert.equal(fs.readFileSync(path.join(uploads, "2024", "index.html"), "utf8"), "own");
    assert.equal(fs.statSync(path.join(uploads, "2024")).mode & 0o777, 0o700);
    assert.equal(fs.readFileSync(path.join(uploads, "avatars"), "utf8"), "a file now");
    assert.deepEqual(fake.logs.filter((l) => l.includes("peringatan")).map((l) => l.split(": ").slice(0, 2).join(": ")), [
      "[deploy] peringatan: folder public/uploads/avatars tidak dapat dibuat",
    ]);
  });

  it("anything else in such a folder is refused, and the message names one file", async () => {
    await register("words");
    const app = appPaths(env.paths, "words");
    const manifest = nodeManifest("words", { ...NESTED, package: ["dist", "public", "data"] });
    const deep = `data/${"a/".repeat(11)}.gitkeep`;
    const many = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`data/f${i}/.gitkeep`, ""]));
    /** @type {[Record<string, string>, Record<string, string>, RegExp][]} */
    const cases = [
      [{ "public/uploads/2024/foto.jpg": "x", "public/uploads/.gitkeep": "" }, {}, /folder "public\/uploads" ada di paket, padahal itu folder shared \(data\)\. Hapus "public\/uploads\/2024\/foto\.jpg" dari repositori atau hasil build, simpan berkas bawaan aplikasi di folder lain, atau keluarkan "public\/uploads" dari "shared" di deploy\.json jika aplikasi tidak menulis ke sana\. Yang boleh ada di folder shared hanya berkas penanda seperti \.gitkeep$/],
      [{ "data/.gitkeep/x": "" }, {}, /Hapus "data\/\.gitkeep\/x"/],
      [{ "data/index.php": "" }, {}, /Hapus "data\/index\.php"/],
      [{ "data/README.md": "x".repeat(8193) }, {}, /Hapus "data\/README\.md"/],
      [{}, { "data/.gitkeep": "/etc/passwd" }, /Hapus "data\/\.gitkeep"/],
      [{}, { data: "/etc" }, /"data" di paket bukan folder biasa/],
      [{}, { "public/uploads": "../dist" }, /"public\/uploads" di paket bukan folder biasa/],
      [{ data: "x" }, {}, /"data" di paket bukan folder biasa/],
      [{ [deep]: "" }, {}, /folder "data" di paket terlalu dalam atau berisi terlalu banyak/],
      [many, {}, /folder "data" di paket terlalu dalam atau berisi terlalu banyak/],
    ];
    for (const [files, links, message] of cases) {
      const archive = makeArchive(env.root, manifest, { ...NODE_FILES, ...files }, links);
      await assert.rejects(deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: SHA1, archive, stableMs: 0 }), message);
      assert.deepEqual(below(app.shared).filter((f) => f !== ".env"), [], "nothing was made yet");
      assert.deepEqual(fs.readdirSync(app.releases), []);
    }
  });

  it("a link or a file of the package in the place of a folder above it is never followed", async () => {
    await register("words");
    const app = appPaths(env.paths, "words");
    const outside = path.join(env.root, "outside");
    fs.mkdirSync(path.join(outside, "uploads"), { recursive: true });
    const manifest = nodeManifest("words", { shared: ["public/a/uploads"], package: ["dist", "public"] });
    for (const [link, target] of [["public", outside], ["public/a", outside], ["public/a", "../dist"], ["public", "missing"]]) {
      const archive = makeArchive(env.root, manifest, NODE_FILES, { [link ?? ""]: target ?? "" });
      await assert.rejects(
        deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: SHA1, archive, stableMs: 0 }),
        new RegExp(`folder shared "public/a/uploads" tidak dapat dipakai: "${link}" di paket bukan folder biasa`),
      );
    }
    await assert.rejects(run("words", SHA1, manifest, fakeSystem(), { ...NODE_FILES, "public/a": "a file" }), /"public\/a" di paket bukan folder biasa/);
    assert.deepEqual(below(outside), ["uploads"]);
    assert.deepEqual(below(app.shared), [".env"]);
  });

  it("a link in shared/ in the place of a nested folder, planted while the app owned the folder above it, is refused", async () => {
    await register("words");
    const app = appPaths(env.paths, "words");
    const outside = path.join(env.root, "outside");
    fs.mkdirSync(path.join(outside, "uploads"), { recursive: true });
    const go = () => run("words", SHA1, nodeManifest("words", NESTED), fakeSystem());
    fs.symlinkSync(outside, path.join(app.shared, "public"));
    await assert.rejects(go(), /shared\/public bukan folder biasa/);
    fs.unlinkSync(path.join(app.shared, "public"));
    fs.mkdirSync(path.join(app.shared, "public"));
    fs.symlinkSync(outside, path.join(app.shared, "public", "uploads"));
    await assert.rejects(go(), /shared\/public\/uploads bukan folder biasa/);
    assert.deepEqual(below(outside), ["uploads"]);
  });

  it("a folder inside one that the active version writes to is refused: that version must keep working", async () => {
    await register("words");
    const app = appPaths(env.paths, "words");
    await run("words", SHA1, nodeManifest("words", { shared: ["data"] }), fakeSystem());
    const active = fs.readlinkSync(app.current);
    const fake = fakeSystem();
    await assert.rejects(run("words", SHA2, nodeManifest("words", { shared: ["data/uploads"] }), fake), /"data\/uploads" berada di dalam "data", folder shared versi yang sedang aktif/);
    assert.ok(!fake.calls.some((c) => c.startsWith("chown") && c.includes(app.shared)));
    assert.equal(fs.readlinkSync(app.current), active);
    assert.deepEqual(below(path.join(app.shared, "data")), []);
  });
});

describe("deploy app node", () => {
  it("release baru aktif: current, data shared, systemd, Caddy, state", async () => {
    await register("words");
    const fake = fakeSystem();
    await run("words", SHA1, nodeManifest("words", { domains: ["words.example.com"] }), fake);

    const app = appPaths(env.paths, "words");
    const release = fs.readlinkSync(app.current);
    assert.match(release, /^releases\/\d{14}-a1b2c3d4e5f6$/);
    assert.equal(fs.readlinkSync(path.join(app.dir, release, "data")), "../../shared/data");
    assert.ok(fs.statSync(path.join(app.shared, "data")).isDirectory());
    assert.ok(fs.readFileSync(app.dropIn, "utf8").includes(`ExecStart=${env.paths.runtimes}/node/24/bin/node dist/server.js`));
    assert.match(fs.readFileSync(app.site, "utf8"), /^words\.example\.com \{$/m);
    assert.ok(fake.calls.includes("systemctl restart app@words.service"));
    assert.ok(fake.calls.includes("systemctl reload caddy"));
    const state = readState(app, "words");
    assert.equal(state.current?.sha, SHA1);
    assert.equal(state.history.at(-1)?.result, "ok");
  });

  it("folder shared yang sudah ada (mis. dibuat restore sebagai root) tetap di-chown ke app-<nama> dan mode 750 saat deploy", async () => {
    await register("words");
    const app = appPaths(env.paths, "words");
    const target = path.join(app.shared, "data");
    fs.mkdirSync(target, { recursive: true, mode: 0o755 });
    fs.chmodSync(target, 0o755);
    const fake = fakeSystem();
    await run("words", SHA1, nodeManifest("words"), fake);
    assert.ok(fake.calls.includes(`chown app-words:app-words ${target}`));
    assert.equal(fs.statSync(target).mode & 0o777, 0o750);
  });

  it("the health check ends after its time also when the clock of the server jumps, and a jump ahead does not cut it short", async () => {
    await register("words");
    for (const jump of [-3600_000, 3600_000]) {
      const fake = fakeSystem({ health: () => (++asked < 4 ? 502 : jump > 0 ? 200 : 502) });
      let asked = 0;
      let passed = 0;
      const { now } = fake.sys;
      fake.sys.now = () => new Date(now().getTime() + (asked > 0 ? jump : 0));
      fake.sys.monotonic = () => passed;
      fake.sys.sleep = async (ms) => {
        passed += ms;
        if (passed > 60_000) assert.fail("still waiting");
      };
      const result = run("words", jump > 0 ? SHA2 : SHA1, nodeManifest("words"), fake);
      if (jump > 0) await result;
      else await assert.rejects(result, /menjawab HTTP 502, bukan 200 sampai 399/);
    }
  });

  it("health check gagal → kembali ke release sebelumnya, release gagal dihapus", async () => {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    const app = appPaths(env.paths, "words");
    const good = fs.readlinkSync(app.current);
    const goodSite = fs.readFileSync(app.site, "utf8");

    const fake = fakeSystem({ health: () => 502 });
    await assert.rejects(
      run("words", SHA2, nodeManifest("words", { domains: ["baru.example.com"] }), fake),
      /menjawab HTTP 502, bukan 200 sampai 399/,
    );
    assert.equal(fs.readlinkSync(app.current), good);
    assert.equal(fs.readFileSync(app.site, "utf8"), goodSite);
    assert.equal(fs.readdirSync(app.releases).length, 1);
    assert.equal(fake.calls.filter((c) => c === "systemctl restart app@words.service").length, 2);
    assert.ok(fake.logs.some((l) => l.includes("baris log aplikasi")));
    const state = readState(app, "words");
    assert.equal(state.current?.sha, SHA1);
    assert.equal(state.history.at(-1)?.result, "failed");
  });

  /** journalctl with the lines of an app. @param {string[]} lines */
  const journal = (lines) => (/** @type {string} */ cmd, /** @type {string[]} */ args) =>
    cmd === "journalctl" ? { status: 0, stdout: `${lines.slice(-Number(args[args.indexOf("-n") + 1])).join("\n")}\n`, stderr: "" } : undefined;
  /** The lines printed from the journal of a unit, and the line after them. @param {string[]} logs @param {string} unit */
  const excerpt = (logs, unit) => {
    const at = logs.indexOf(`[deploy] log terakhir ${unit}:`);
    assert.ok(at >= 0, logs.join("\n"));
    return { lines: (logs[at + 1] ?? "").split("\n"), next: logs[at + 2] ?? "" };
  };

  it("the log of a PHP app that fails has its errors, not the lines of their stack traces", async () => {
    await register("toko");
    // Laravel with LOG_CHANNEL=stderr: 47 lines for one error.
    const error = (/** @type {number} */ n) => [
      `[2026-12-24 01:00:0${n}] production.ERROR: Koneksi ${n} ditolak {"exception":"[object] (PDOException(code: 2002): Koneksi ${n} ditolak at /srv/apps/toko/current/a.php:3)`,
      "[stacktrace]",
      ...Array.from({ length: 43 }, (_, i) => `#${i} /srv/apps/toko/current/vendor/laravel/framework/src/Pipeline.php(${i}): handle()`),
      "#43 {main}",
      '"} ',
    ];
    const kept = (/** @type {number} */ n) => error(n).filter((line) => !line.startsWith("#"));
    const unit = "app@toko.service";
    const fail = async (/** @type {string} */ sha, /** @type {string[]} */ lines) => {
      const fake = fakeSystem({ health: () => 500, runHook: journal(lines) });
      await assert.rejects(run("toko", sha, phpManifest("toko"), fake, PHP_FILES), /menjawab HTTP 500/);
      return excerpt(fake.logs, unit);
    };
    const { lines, next } = await fail(SHA1, ["NOTICE: ready", ...error(1), ...error(2), "  #1 [internal function]: handle()", "#2 phar:///srv/apps/toko/current/a.phar/b.php(3): run()", "#7 pesanan diproses", "#12 {isi}", "Issue #12 is open", "#hashtag"]);
    assert.deepEqual(lines, ["NOTICE: ready", ...kept(1), ...kept(2), "#7 pesanan diproses", "#12 {isi}", "Issue #12 is open", "#hashtag"]);
    assert.equal(next, "[deploy] Baris jejak PHP (#0, #1, dan seterusnya) tidak ditampilkan. Log lengkapnya ada di halaman Log aplikasi ini di panel, atau: sudo shiplite logs toko");
    // No more than 40, and nothing to tell when nothing was left out.
    const many = Array.from({ length: 500 }, (_, i) => `baris ${i}`);
    assert.deepEqual((await fail(SHA2, many)).lines, many.slice(-40));
    assert.doesNotMatch((await fail(SHA2, many)).next, /tidak ditampilkan/);
  });

  it("the log of another app that fails keeps every line, also one that looks like a stack trace of PHP", async () => {
    await register("words");
    const lines = Array.from({ length: 60 }, (_, i) => `#${i} langkah`);
    const fake = fakeSystem({ health: () => 500, runHook: journal(lines) });
    await assert.rejects(run("words", SHA1, nodeManifest("words"), fake), /menjawab HTTP 500/);
    const found = excerpt(fake.logs, "app@words.service");
    assert.deepEqual(found.lines, lines.slice(-40));
    assert.doesNotMatch(found.next, /tidak ditampilkan/);
  });

  it("cek sehat gagal dan PORT di shared/.env kosong atau berbeda dari deploy.json: pesannya menyebut PORT itu", async () => {
    await register("words");
    const app = appPaths(env.paths, "words");
    /** @param {string} envText @param {import("./helpers.js").FakeOptions} [options] */
    const failure = async (envText, options = { health: () => 0 }) => {
      fs.writeFileSync(app.env, envText);
      const fake = fakeSystem(options);
      const error = await run("words", SHA1, nodeManifest("words"), fake).then(
        () => assert.fail("deploy seharusnya gagal"),
        (/** @type {Error} */ e) => e,
      );
      assert.equal(readState(app, "words").history.at(-1)?.error, error.message);
      assert.equal(fs.readFileSync(app.env, "utf8"), envText, ".env tidak diubah");
      return error.message;
    };
    const other = "TOKEN=rahasia-sekali\n";

    assert.match(await failure(`${other}PORT=4999\n`), /tidak menjawab dalam 5 detik; PORT=4999 di shared\/\.env berbeda dari port 4300 di deploy\.json/);
    for (const empty of ["PORT=\n", 'PORT=""\n']) {
      assert.match(await failure(`${other}${empty}`), /; PORT di shared\/\.env kosong, padahal port di deploy\.json 4300/);
    }
    // Baris terakhir yang dipakai systemd.
    assert.match(await failure("PORT=4300\nPORT=4999\n"), /PORT=4999/);
    // Juga kalau gagalnya karena crash (mis. port itu sudah dipakai).
    assert.match(await failure("PORT=4999\n", { restarts: () => 1 }), /crash saat start; PORT=4999/);
    // Nilai yang bukan nomor port tidak disalin ke pesan.
    const junk = await failure("PORT=rahasia-sekali\n");
    assert.match(junk, /PORT di shared\/\.env bukan nomor port/);
    assert.doesNotMatch(junk, /rahasia/);
    for (const fine of [other, `${other}PORT=4300\n`, `${other}PORT="4300"\n`, "# PORT=4999\nPORT=4999\nPORT=4300\n"]) {
      const message = await failure(fine);
      assert.doesNotMatch(message, /PORT|rahasia/, fine);
    }
  });

  it("PORT di shared/.env yang berbeda tidak ditolak: deploy yang sehat tetap jalan", async () => {
    await register("words", "PORT=4999\n");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA1);
    assert.equal(fs.readFileSync(appPaths(env.paths, "words").env, "utf8"), "PORT=4999\n");
  });

  it("service mati setelah sempat sehat (mis. 409) → gagal", async () => {
    await register("words");
    let checks = 0;
    const fake = fakeSystem({ activeState: () => (checks++ < 1 ? "activating" : "failed") });
    await assert.rejects(run("words", SHA1, nodeManifest("words"), fake), /berhenti/);
  });

  it("proses crash berulang (restart otomatis systemd) → gagal cepat, versi lama dinyalakan ulang", async () => {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    let restartCount = 0;
    const fake = fakeSystem({ health: () => 0, restarts: () => restartCount++ });
    await assert.rejects(run("words", SHA2, nodeManifest("words"), fake), /crash saat start/);
    const resets = fake.calls.filter((c) => c === "systemctl reset-failed app@words.service");
    assert.equal(resets.length, 2); // sebelum versi baru, dan sebelum versi lama dinyalakan ulang
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA1);
  });

  it("deploy pertama gagal → app tidak aktif sama sekali", async () => {
    await register("words");
    const fake = fakeSystem({ caddyValid: false });
    await assert.rejects(run("words", SHA1, nodeManifest("words"), fake), /caddy validate/);
    const app = appPaths(env.paths, "words");
    assert.equal(fs.existsSync(app.current), false);
    assert.equal(fs.existsSync(app.site), false);
    assert.equal(fs.existsSync(app.dropIn), false);
    assert.ok(fake.calls.includes("systemctl disable --now --quiet app@words.service"));
  });

  it("ditolak sebelum menyentuh app: nama beda, env wajib kosong, versi Node beda, data ikut paket", async () => {
    await register("words", "LLM_API_KEY=\n");
    const cases = /** @type {[Record<string, unknown>, Record<string, string>, RegExp, object?][]} */ ([
      [nodeManifest("lain"), NODE_FILES, /aplikasi "words"/],
      [nodeManifest("words", { required_env: ["LLM_API_KEY"] }), NODE_FILES, /env belum diisi: LLM_API_KEY/],
      [nodeManifest("words"), NODE_FILES, /server belum memiliki Node 24\. Jalankan: sudo shiplite runtime add node 24/, { nodeVersion: "v22.1.0" }],
      [nodeManifest("words"), { ...NODE_FILES, "data/app.db": "x" }, /folder "data" ada di paket/],
      [nodeManifest("words", { start: ["node", "dist/tidak-ada.js"] }), NODE_FILES, /tidak ada di paket/],
      [nodeManifest("words"), { ...NODE_FILES, ".shiplite/x": "x" }, /"\.shiplite" dipakai platform, tidak boleh ada di paket/],
    ]);
    for (const [manifest, files, message, options] of cases) {
      const fake = fakeSystem(options);
      await assert.rejects(run("words", SHA1, manifest, fake, files), message);
      assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")), String(message));
    }
    const app = appPaths(env.paths, "words");
    assert.equal(fs.existsSync(app.current), false);
    assert.deepEqual(fs.readdirSync(app.releases), []);
  });

  it("opsi Node di depan file start dilewati; file skrip yang dicek", async () => {
    await register("words");
    const flag = ["node", "--disable-warning=ExperimentalWarning"];
    await assert.rejects(
      run("words", SHA1, nodeManifest("words", { start: [...flag, "dist/tidak-ada.js"] }), fakeSystem()),
      /file start "dist\/tidak-ada\.js" tidak ada di paket/,
    );
    // Hanya opsi: tidak ada file skrip.
    for (const start of [["node", "--version"], ["node", "--check"]]) {
      await assert.rejects(run("words", SHA1, nodeManifest("words", { start }), fakeSystem()), /start tidak memiliki file skrip/, start.join(" "));
    }
    // Opsi dengan nilai terpisah ditolak (nilainya bisa disangka file); bentuk --opsi=nilai boleh.
    for (const opt of ["--require", "-r", "--import", "--loader", "--eval", "-e"]) {
      await assert.rejects(
        run("words", SHA1, nodeManifest("words", { start: ["node", opt, "./pre.js", "dist/server.js"] }), fakeSystem()),
        /opsi "[^"]+" dengan nilai terpisah tidak didukung di start; tulis --\S+=<nilai>/,
        opt,
      );
    }
    await run("words", SHA2, nodeManifest("words", { start: [...flag, "--require=./pre.js", "dist/server.js"] }), fakeSystem(), { ...NODE_FILES, "pre.js": "" });
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA2);
  });

  it("argumen SETELAH file skrip bebas, termasuk yang mirip opsi Node (-p, -e)", async () => {
    await register("words");
    let n = 0;
    for (const args of [["-p", "3000"], ["-e", "production"], ["--require", "x"], ["--env-file", "y", "-r", "z"]]) {
      const sha = `${String(n).repeat(7)}abc`;
      n += 1;
      await run("words", sha, nodeManifest("words", { start: ["node", "dist/server.js", ...args] }), fakeSystem());
    }
    const worker = { jobs: { start: ["node", "dist/worker.js", "-p", "3000"] } };
    await run("words", SHA2, nodeManifest("words", { workers: worker, release: ["node", "dist/server.js", "-e", "migrate"] }), fakeSystem(), { ...NODE_FILES, "dist/worker.js": "" });
  });

  it("semua opsi Node dengan nilai terpisah ditolak di depan file skrip (start, worker, release)", async () => {
    await register("words");
    const options = [
      "-r", "--require", "--import", "--loader", "--experimental-loader", "-e", "--eval", "-p", "--print",
      "--env-file", "--env-file-if-exists", "--conditions", "-C", "--input-type", "--watch-path", "--title",
      "--experimental-default-type", "--disable-warning", "--run", "--redirect-warnings", "--icu-data-dir",
      "--unhandled-rejections", "--max-old-space-size", "--stack-trace-limit", "--dns-result-order",
      "--diagnostic-dir", "--report-dir", "--openssl-config", "--tls-cipher-list", "--localstorage-file",
    ];
    for (const opt of options) {
      const command = ["node", opt, "./pre.js", "dist/server.js"];
      const message = /opsi "[^"]+" dengan nilai terpisah tidak didukung di (start|workers\.jobs|release)/;
      await assert.rejects(run("words", SHA1, nodeManifest("words", { start: command }), fakeSystem()), message, `start ${opt}`);
      await assert.rejects(run("words", SHA1, nodeManifest("words", { workers: { jobs: { start: command } } }), fakeSystem()), message, `worker ${opt}`);
      await assert.rejects(run("words", SHA1, nodeManifest("words", { release: command }), fakeSystem()), message, `release ${opt}`);
    }
  });

  it("bentrok domain/port dengan app lain ditolak", async () => {
    await register("satu");
    await register("dua");
    await run("satu", SHA1, nodeManifest("satu", { domains: ["x.com"], port: 4300 }), fakeSystem());
    await assert.rejects(
      run("dua", SHA1, nodeManifest("dua", { domains: ["x.com"], port: 4300 }), fakeSystem()),
      (error) => error instanceof DeployError && /domain x\.com/.test(error.message) && /port 4300/.test(error.message),
    );
  });

  it("app belum terdaftar dan sha tidak valid ditolak", async () => {
    await assert.rejects(run("hantu", SHA1, nodeManifest("hantu"), fakeSystem()), /belum terdaftar/);
    await register("words");
    await assert.rejects(run("words", "bukan-sha", nodeManifest("words"), fakeSystem()), /sha tidak valid/);
  });

  it(`release lama dibersihkan: ${KEEP_RELEASES} terbaru (+ previous) disimpan`, async () => {
    await register("words");
    for (let i = 0; i < 6; i += 1) {
      await run("words", `${String(i).repeat(7)}abc`, nodeManifest("words"), fakeSystem());
    }
    const app = appPaths(env.paths, "words");
    const releases = fs.readdirSync(app.releases).sort();
    assert.equal(releases.length, KEEP_RELEASES);
    assert.equal(`releases/${releases.at(-1)}`, fs.readlinkSync(app.current));
  });

  it("kunci deploy: deploy lain yang sedang jalan ditolak", async () => {
    await register("words");
    fs.writeFileSync(appPaths(env.paths, "words").lock, String(process.pid));
    await assert.rejects(run("words", SHA1, nodeManifest("words"), fakeSystem()), /sedang berjalan/);
  });

  it("deploy menunggu restart, menolak deploy lain, dan gagal kalau app dihapus selama menunggu", async () => {
    await register("words");
    const app = appPaths(env.paths, "words");
    /** Sleep palsu: `onSleep` dipanggil tiap tidur dengan urutannya. @param {(count: number) => void} [onSleep] */
    const sleeping = (onSleep) => {
      const fake = fakeSystem();
      const slept = { count: 0, ms: 0 };
      fake.sys.sleep = async (ms) => {
        slept.count += 1;
        slept.ms += ms;
        onSleep?.(slept.count);
      };
      return { fake, slept };
    };

    const release = holdLock(app.lock, "restart");
    const waits = sleeping((count) => {
      assert.ok(!waits.fake.calls.some((c) => c.startsWith("tar")), "belum menyentuh paket selama menunggu");
      if (count === 3) release();
    });
    // Setelah kunci lepas, sleep berikutnya milik health check (stableMs).
    waits.fake.sys.httpStatus = async () => {
      waits.fake.sys.sleep = async () => {};
      return 200;
    };
    await run("words", SHA1, nodeManifest("words"), waits.fake);
    assert.equal(waits.slept.count, 3);
    assert.equal(readState(app, "words").current?.sha, SHA1);
    assert.equal(fs.existsSync(app.lock), false);

    for (const [kind, message] of /** @type {[string, string][]} */ ([
      ["deploy", "deployment lain untuk aplikasi ini sedang berjalan; coba lagi nanti"],
      ["rollback", "aplikasi sedang di-deploy; coba lagi nanti"],
    ])) {
      const free = holdLock(app.lock, kind);
      const refused = sleeping();
      await assert.rejects(run("words", SHA2, nodeManifest("words"), refused.fake), (e) => e instanceof DeployError && e.message === message);
      assert.equal(refused.slept.count, 0, `${kind}: langsung ditolak`);
      free();
    }

    const stuck = holdLock(app.lock, "restore");
    const late = sleeping();
    await assert.rejects(run("words", SHA2, nodeManifest("words"), late.fake), (e) => e instanceof DeployError && e.message === "aplikasi sedang dikerjakan (restore); coba lagi nanti");
    assert.equal(late.slept.ms, 600_000);
    stuck();

    const removing = holdLock(app.lock, "remove");
    const gone = sleeping(() => {
      fs.rmSync(app.registration);
      removing();
    });
    const releases = fs.readdirSync(app.releases);
    await assert.rejects(run("words", SHA2, nodeManifest("words"), gone.fake), (e) => e instanceof DeployError && /belum terdaftar/.test(e.message));
    assert.deepEqual(fs.readdirSync(app.releases), releases);
    assert.deepEqual(gone.fake.calls, []);
    assert.equal(fs.existsSync(app.lock), false);
  });

  it("restart menunggu paling lama 60 detik; rollback langsung menolak deploy yang sedang jalan", async () => {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    const lock = appPaths(env.paths, "words").lock;
    const free = holdLock(lock, "deploy");
    const fake = fakeSystem();
    let ms = 0;
    fake.sys.sleep = async (n) => {
      ms += n;
    };
    const opts = { paths: env.paths, sys: fake.sys, name: "words", healthTimeoutMs: 5_000, stableMs: 0 };
    const busy = (/** @type {unknown} */ e) => e instanceof DeployError && e.message === "aplikasi sedang di-deploy; coba lagi nanti";
    await assert.rejects(restartApp(opts), busy);
    assert.equal(ms, 60_000);
    ms = 0;
    await assert.rejects(rollback(opts), busy);
    assert.equal(ms, 0);
    assert.deepEqual(fake.calls, []);
    free();
    await restartApp(opts);
    assert.equal(fs.existsSync(lock), false);
  });
});

describe("rollback", () => {
  it("kembali ke release sebelumnya, lalu bisa maju lagi", async () => {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    await run("words", SHA2, nodeManifest("words"), fakeSystem());
    const app = appPaths(env.paths, "words");

    await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "words", healthTimeoutMs: 5_000, stableMs: 0 });
    assert.equal(readState(app, "words").current?.sha, SHA1);
    assert.match(fs.readlinkSync(app.current), /-a1b2c3d4e5f6$/);

    await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "words", healthTimeoutMs: 5_000, stableMs: 0 });
    assert.equal(readState(app, "words").current?.sha, SHA2);
  });

  it("the shared folders belong to the app again, but only where nobody else can put a link", async () => {
    await register("words");
    const app = appPaths(env.paths, "words");
    await run("words", SHA1, nodeManifest("words", { shared: ["data", "public/uploads"] }), fakeSystem());
    await run("words", SHA2, nodeManifest("words", { shared: [] }), fakeSystem());
    const back = async () => {
      const fake = fakeSystem();
      await rollback({ paths: env.paths, sys: fake.sys, name: "words", stableMs: 0 });
      const first = fake.calls.findIndex((c) => c.startsWith("systemctl"));
      return fake.calls.flatMap((c, i) => (c.startsWith("chown") && c.includes(`${app.shared}/`) ? [`${i < first ? "" : "late: "}${c.replace(`${app.shared}/`, "")}`] : []));
    };
    assert.deepEqual(await back(), ["chown app-words:app-words data", "chown app-words:app-words public/uploads"]);
    assert.deepEqual(await back(), []);
    fs.chmodSync(path.join(app.shared, "public"), 0o770);
    fs.rmdirSync(path.join(app.shared, "data"));
    assert.deepEqual(await back(), [], "a folder that others can write to, and one that is gone");
    assert.equal(fs.statSync(path.join(app.shared, "public")).mode & 0o777, 0o770);
  });

  it("tanpa release sebelumnya → ditolak", async () => {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    await assert.rejects(
      rollback({ paths: env.paths, sys: fakeSystem().sys, name: "words" }),
      /tidak ada release sebelumnya/,
    );
  });
});

describe("deploy app php", () => {
  it("root mode: the unit runs php-serve from the release", async () => {
    await register("toko");
    const fake = fakeSystem();
    await run("toko", SHA1, phpManifest("toko"), fake, PHP_FILES);
    const app = appPaths(env.paths, "toko");
    const dropIn = fs.readFileSync(app.dropIn, "utf8");
    assert.ok(dropIn.includes(`ExecStart=/bin/bash ${app.current}/.shiplite/php-serve /usr/sbin/php-fpm8.4 ${app.current}/.shiplite\n`), dropIn);
    assert.ok(dropIn.includes(`Environment=PHP_BINARY=/usr/bin/php8.4 PHPRC=${app.current}/.shiplite\n`), dropIn);
    assert.ok(fake.calls.includes("systemctl restart app@toko.service"));
  });

  const LARAVEL = ["app/public", "framework/cache/data", "framework/sessions", "framework/views", "logs"];
  /** Semua folder dan berkas di bawah dir. @param {string} dir */
  const below = (dir) => /** @type {string[]} */ (fs.readdirSync(dir, { recursive: true })).sort();

  it("Laravel: subfolder storage sudah ada sebelum service dinyalakan; tanpa keluaran tambahan", async () => {
    await register("toko");
    const storage = path.join(appPaths(env.paths, "toko").shared, "storage");
    const fake = fakeSystem();
    /** @type {string[][]} */
    const seen = [];
    const { run: real } = fake.sys;
    fake.sys.run = (cmd, args, opts) => {
      if (cmd === "systemctl" && args[0] === "restart") seen.push(below(storage));
      return real(cmd, args, opts);
    };
    await run("toko", SHA1, phpManifest("toko", { shared: ["storage"] }), fake, PHP_FILES);
    const all = ["app", ...LARAVEL, "framework", "framework/cache"].sort();
    assert.deepEqual(seen, [all]);
    assert.deepEqual(fake.logs.filter((l) => l.includes("storage")), []);

    // Deploy berikutnya: yang ada (isi, mode, waktu) tidak disentuh.
    fs.writeFileSync(path.join(storage, "logs", "laravel.log"), "lama");
    fs.chmodSync(path.join(storage, "logs"), 0o700);
    fs.utimesSync(path.join(storage, "framework", "views"), 1, 1);
    fs.rmdirSync(path.join(storage, "framework", "sessions"));
    const second = fakeSystem();
    await run("toko", SHA2, phpManifest("toko", { shared: ["storage"] }), second, PHP_FILES);
    assert.deepEqual(below(storage), [...all, "logs/laravel.log"].sort());
    assert.equal(fs.readFileSync(path.join(storage, "logs", "laravel.log"), "utf8"), "lama");
    assert.equal(fs.statSync(path.join(storage, "logs")).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(storage, "framework", "views")).mtimeMs, 1000);
    assert.deepEqual(second.logs.filter((l) => l.includes("storage")), []);
  });

  it("subfolder storage tidak dibuat untuk PHP tanpa artisan, artisan yang bukan berkas, atau tanpa shared storage", async () => {
    await register("toko");
    const { shared } = appPaths(env.paths, "toko");
    const cases = /** @type {[Record<string, unknown>, Record<string, string>][]} */ ([
      [{ shared: ["storage"], package: ["public"] }, { "public/index.php": "<?php\n" }],
      [{ shared: ["storage"] }, { "public/index.php": "<?php\n", "artisan/x": "" }],
      [{ shared: ["data"] }, PHP_FILES],
    ]);
    for (const [i, [over, files]] of cases.entries()) {
      await run("toko", `${i}${SHA1.slice(1)}`, phpManifest("toko", over), fakeSystem(), files);
      for (const dir of fs.readdirSync(shared, { withFileTypes: true }).filter((e) => e.isDirectory())) assert.deepEqual(below(path.join(shared, dir.name)), []);
    }
  });

  it("subfolder storage yang gagal dibuat → peringatan, deploy tetap jalan", async () => {
    await register("toko");
    const storage = path.join(appPaths(env.paths, "toko").shared, "storage");
    fs.mkdirSync(storage, { recursive: true });
    fs.writeFileSync(path.join(storage, "logs"), "berkas");
    const fake = fakeSystem();
    await run("toko", SHA1, phpManifest("toko", { shared: ["storage"] }), fake, PHP_FILES);
    const warnings = fake.logs.filter((l) => l.includes("storage"));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /^\[deploy\] peringatan: folder storage\/logs tidak dapat dibuat: .*EEXIST/);
    assert.equal(fs.readFileSync(path.join(storage, "logs"), "utf8"), "berkas");
    assert.ok(fs.statSync(path.join(storage, "framework", "views")).isDirectory());
  });

  it("tanpa public/index.php ditolak", async () => {
    await register("toko");
    await assert.rejects(run("toko", SHA1, phpManifest("toko"), fakeSystem(), { artisan: "<?php\n" }), /tidak ada public\/index\.php di paket/);
  });

  it("php_ini harus folder di paket", async () => {
    await register("toko");
    await assert.rejects(run("toko", SHA1, phpManifest("toko", { php_ini: "config/php" }), fakeSystem(), PHP_FILES), /config\/php/);
    await run("toko", SHA2, phpManifest("toko", { php_ini: "config/php" }), fakeSystem(), { ...PHP_FILES, "config/php/a.ini": "x=1\n" });
  });

  it("PHP belum terpasang → pesan berisi perintah runtime add", async () => {
    await register("toko");
    const fake = fakeSystem({ phpVersion: null });
    await assert.rejects(run("toko", SHA1, phpManifest("toko"), fake, PHP_FILES), /server belum memiliki PHP 8\.4\. Jalankan: sudo shiplite runtime add php 8\.4/);
    assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")));
  });

  it("versi PHP beda ditolak", async () => {
    await register("toko");
    await assert.rejects(run("toko", SHA1, phpManifest("toko"), fakeSystem({ phpVersion: "8.3" }), PHP_FILES), /server belum memiliki PHP 8\.4/);
  });
});

describe("PHP: the files in the release", () => {
  const FILES = ["php-fpm.conf", "php-serve", "php.ini", "web.caddy"];
  const START = { root: undefined, start: ["php", "artisan", "serve"] };
  /** @param {string} name @param {ReturnType<typeof fakeSystem>} [fake] */
  const back = (name, fake = fakeSystem()) => rollback({ paths: env.paths, sys: fake.sys, name, healthTimeoutMs: 5_000, stableMs: 0 });
  /** Something that happens right before the app is started. @param {ReturnType<typeof fakeSystem>} fake @param {() => void} look */
  const beforeRestart = (fake, look) => {
    const { run: real } = fake.sys;
    fake.sys.run = (cmd, args, opts) => {
      if (cmd === "systemctl" && args[0] === "restart" && args[1]?.startsWith("app@")) look();
      return real(cmd, args, opts);
    };
  };

  /** The previous release as Shiplite 0.6.0 made it, and its drop-in. @param {Record<string, unknown>} [over] */
  async function oldPrevious(over = {}) {
    await register("toko");
    const app = appPaths(env.paths, "toko");
    await run("toko", SHA1, phpManifest("toko", over), fakeSystem(), PHP_FILES);
    const folder = path.join(fs.realpathSync(app.current), ".shiplite");
    fs.rmSync(folder, { recursive: true });
    if (over.start === undefined) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "frankenphp.caddy"), "# 0.6.0\n");
    }
    await run("toko", SHA2, phpManifest("toko", over), fakeSystem(), PHP_FILES);
    return { app, folder };
  }

  /** An app that still runs with the FrankenPHP of 0.6.0, and so does its worker. */
  async function onFranken() {
    await register("toko");
    const app = appPaths(env.paths, "toko");
    const manifest = phpManifest("toko", { php: "8.6", workers: { queue: { start: ["php", "artisan", "queue:work"] } } });
    await run("toko", SHA1, manifest, fakeSystem({ phpVersion: "8.6" }), PHP_FILES);
    const program = path.join(env.paths.runtimes, "php", "8.6", "frankenphp");
    fs.mkdirSync(path.dirname(program), { recursive: true });
    fs.writeFileSync(program, "");
    const dropIn = `[Service]\nExecStart=${program} run --config ${app.current}/.shiplite/frankenphp.caddy --adapter caddyfile\n`;
    fs.writeFileSync(app.dropIn, dropIn);
    const worker = path.join(env.paths.systemdDir, "app-worker@toko:queue.service.d", "10-deploy.conf");
    fs.writeFileSync(worker, `[Service]\nExecStart=${path.dirname(program)}/php artisan queue:work\n`);
    const next = (/** @type {Parameters<typeof fakeSystem>[0]} */ options = {}) => {
      const fake = fakeSystem({ phpVersion: "8.6", ...options });
      return { fake, done: run("toko", SHA2, manifest, fake, PHP_FILES) };
    };
    return { app, program, dropIn, next };
  }

  it("root mode: php-serve, PHP-FPM, Caddy, and php.ini; no app can change them", async () => {
    await register("toko");
    const app = appPaths(env.paths, "toko");
    const old = process.umask(0o077);
    try {
      await run("toko", SHA1, phpManifest("toko"), fakeSystem(), PHP_FILES);
    } finally {
      process.umask(old);
    }
    const folder = path.join(app.current, ".shiplite");
    assert.equal(fs.statSync(folder).mode & 0o777, 0o755);
    assert.deepEqual(fs.readdirSync(folder).sort(), FILES);
    const manifest = readActiveManifest(env.paths, "toko");
    if (manifest?.type !== "php") throw new Error("php");
    for (const { name, content, mode } of phpFiles(manifest, app.current, { open: [], closed: [] })) {
      assert.equal(fs.readFileSync(path.join(folder, name), "utf8"), content, name);
      assert.equal(fs.statSync(path.join(folder, name)).mode & 0o777, mode, name);
    }
  });

  it("start mode: only php.ini", async () => {
    await register("toko");
    await run("toko", SHA1, phpManifest("toko", START), fakeSystem(), PHP_FILES);
    assert.deepEqual(fs.readdirSync(path.join(appPaths(env.paths, "toko").current, ".shiplite")), ["php.ini"]);
  });

  it("PHP that is only half installed (CLI there, FPM or an extension missing) is refused like no PHP, in both modes", async () => {
    await register("toko");
    for (const [missing, over] of /** @type {[string, Record<string, unknown>][]} */ ([["php8.4-fpm", {}], ["php8.4-fpm", START], ["php8.4-mbstring", {}], ["php8.4-mbstring", START]])) {
      const apt = fakeApt({ installed: ["8.4.29"] });
      apt.packages.delete(missing);
      const cli = { status: 0, stdout: "8.4", stderr: "" };
      const fake = fakeSystem({ runHook: (cmd, args) => (cmd === "/usr/bin/php8.4" ? cli : apt.runHook(cmd, args)) });
      await assert.rejects(run("toko", SHA1, phpManifest("toko", over), fake, PHP_FILES), /server belum memiliki PHP 8\.4\. Jalankan: sudo shiplite runtime add php 8\.4/, missing);
      assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")));
    }
  });

  it("the release command reads the php.ini of the new release", async () => {
    await register("toko");
    const fake = fakeSystem();
    const { run: real } = fake.sys;
    /** @type {string[]} */
    const settings = [];
    fake.sys.run = (cmd, args, opts) => {
      const dir = args.find((arg) => arg.startsWith("--setenv=PHPRC="))?.slice("--setenv=PHPRC=".length);
      if (cmd === "systemd-run" && dir !== undefined) settings.push(dir, fs.readFileSync(path.join(dir, "php.ini"), "utf8"));
      return real(cmd, args, opts);
    };
    await run("toko", SHA1, phpManifest("toko", { ...START, release: ["php", "artisan", "migrate"] }), fake, PHP_FILES);
    assert.deepEqual(settings, [path.join(fs.realpathSync(appPaths(env.paths, "toko").current), ".shiplite"), PHP_INI]);
  });

  it("rollback to a release of 0.6.0: the files are there before the app starts, and frankenphp.caddy stays", async () => {
    const { app, folder } = await oldPrevious();
    const fake = fakeSystem();
    /** @type {string[][]} */
    const seen = [];
    beforeRestart(fake, () => seen.push(fs.readdirSync(path.join(app.current, ".shiplite")).sort()));
    await back("toko", fake);
    assert.deepEqual(seen, [["frankenphp.caddy", ...FILES]]);
    assert.equal(fs.realpathSync(path.join(app.current, ".shiplite")), folder);
    assert.ok(fs.readFileSync(app.dropIn, "utf8").includes(`ExecStart=/bin/bash ${app.current}/.shiplite/php-serve /usr/sbin/php-fpm8.4 ${app.current}/.shiplite\n`));
  });

  it("rollback to a release of 0.6.0 in start mode: it gets its php.ini", async () => {
    const { folder } = await oldPrevious(START);
    await back("toko");
    assert.deepEqual(fs.readdirSync(folder), ["php.ini"]);
  });

  /**
   * The rollback is refused before anything of the running version is touched.
   * @param {ReturnType<typeof appPaths>} app
   * @param {RegExp} message
   * @param {ReturnType<typeof fakeSystem>} [fake]
   */
  async function refused(app, message, fake = fakeSystem()) {
    const state = () => [fs.readlinkSync(app.current), fs.readFileSync(app.dropIn, "utf8"), fs.readFileSync(app.state, "utf8")];
    const before = state();
    await assert.rejects(back("toko", fake), (error) => error instanceof DeployError && message.test(error.message));
    assert.deepEqual(state(), before);
    assert.deepEqual(fake.calls.filter((call) => call.startsWith("systemctl ")), []);
  }

  it("rollback: a link in the place of the folder is refused, and the running version is not restarted", async () => {
    const { app, folder } = await oldPrevious();
    const outside = path.join(env.root, "outside");
    fs.mkdirSync(outside);
    fs.rmSync(folder, { recursive: true });
    fs.symlinkSync(outside, folder);
    await refused(app, /"\.shiplite" di release .* bukan folder/);
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  it("rollback: files that cannot be written are an error, and the running version is not restarted", async () => {
    const { app, folder } = await oldPrevious();
    fs.mkdirSync(path.join(folder, "php-serve"));
    await refused(app, /php-serve/);
  });

  for (const [what, installed, missing] of /** @type {[string, string[], string][]} */ ([
    ["no PHP on the server", [], ""],
    ["one extension missing", ["8.4.29"], "php8.4-mbstring"],
  ])) {
    it(`rollback with ${what}: refused with what to do, and the running version is not restarted`, async () => {
      const { app, folder } = await oldPrevious();
      const apt = fakeApt({ installed });
      apt.packages.delete(missing);
      await refused(app, /^server belum memiliki PHP 8\.4\. Jalankan: sudo shiplite runtime add php 8\.4$/, fakeSystem({ runHook: apt.runHook }));
      assert.deepEqual(fs.readdirSync(folder), ["frankenphp.caddy"]);
    });
  }

  it("rollback of an app that is not PHP does not look at its runtime, as before", async () => {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    await run("words", SHA2, nodeManifest("words"), fakeSystem());
    const fake = fakeSystem({ nodeVersion: null });
    await back("words", fake);
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA1);
    assert.ok(!fake.calls.some((call) => call.includes("--version")));
  });

  it("rollback: links in the folder are replaced, not followed", async () => {
    const { folder } = await oldPrevious();
    const outside = path.join(env.root, "outside");
    fs.writeFileSync(outside, "mine");
    for (const name of ["php.ini", "php.ini.tmp", "php-serve.tmp"]) fs.symlinkSync(outside, path.join(folder, name));
    await back("toko");
    assert.equal(fs.readFileSync(outside, "utf8"), "mine");
    assert.deepEqual(fs.readdirSync(folder).sort(), ["frankenphp.caddy", ...FILES]);
    for (const name of FILES) assert.ok(fs.lstatSync(path.join(folder, name)).isFile(), name);
  });

  it("a program that reads the old files keeps them: they are replaced, not written over", async () => {
    await register("toko");
    await run("toko", SHA1, phpManifest("toko"), fakeSystem(), PHP_FILES);
    const release = fs.realpathSync(appPaths(env.paths, "toko").current);
    const file = path.join(release, ".shiplite", "php-serve");
    fs.writeFileSync(file, "# of an older version\n");
    const fd = fs.openSync(file, "r");
    try {
      const manifest = readActiveManifest(env.paths, "toko");
      if (manifest === null) throw new Error("manifest");
      writePhpFiles({ paths: env.paths, sys: fakeSystem().sys }, release, manifest);
      assert.equal(fs.readFileSync(fd, "utf8"), "# of an older version\n");
    } finally {
      fs.closeSync(fd);
    }
    assert.equal(fs.readFileSync(file, "utf8"), PHP_SERVE);
  });

  it("an update of Shiplite and a restart leave an app with FrankenPHP as it is", async () => {
    const { app, program, dropIn } = await onFranken();
    const folder = path.join(fs.realpathSync(app.current), ".shiplite");
    fs.rmSync(folder, { recursive: true });
    const fake = fakeSystem();
    // What install.sh runs, and what the owner may do afterwards.
    for (const command of [["space", "sync"], ["runtime", "ensure", "--runtime", "none"], ["restart", "toko"]]) {
      assert.equal(await main(command, { paths: env.paths, sys: fake.sys }), 0, `${command.join(" ")}\n${fake.logs.join("\n")}`);
    }
    assert.equal(fs.readFileSync(app.dropIn, "utf8"), dropIn);
    assert.equal(fs.existsSync(folder), false);
    assert.ok(fs.existsSync(program));
  });

  it("the deployment that moves the last app away from FrankenPHP deletes it, after the health check", async () => {
    const { app, program, next } = await onFranken();
    const { fake, done } = next({
      health: () => {
        assert.ok(fs.existsSync(program), "still there during the health check");
        assert.equal(lockHolder(app.lock), "deploy", "the lock that must not stop the cleanup of its own deployment");
        return 200;
      },
    });
    await done;
    assert.equal(fs.existsSync(path.join(env.paths.runtimes, "php")), false);
    assert.ok(fake.logs.includes("FrankenPHP dihapus: tidak ada lagi aplikasi yang memakainya."));
  });

  it("a failed deployment goes back to the drop-in with FrankenPHP, which is still there", async () => {
    const { app, program, dropIn, next } = await onFranken();
    await assert.rejects(next({ health: () => 500 }).done, /menjawab HTTP 500/);
    assert.equal(fs.readFileSync(app.dropIn, "utf8"), dropIn);
    assert.ok(fs.existsSync(program));
  });

  it("FrankenPHP that cannot be deleted is a line in the log, not a failed deployment", async () => {
    const { app, program, next } = await onFranken();
    fs.mkdirSync(path.join(env.paths.systemdDir, "app@lain.service.d", "10-deploy.conf"), { recursive: true });
    const { fake, done } = next();
    await done;
    assert.ok(fs.existsSync(program));
    assert.match(fake.logs.join("\n"), /^! FrankenPHP belum dapat dihapus/m);
    assert.equal(readState(app, "toko").history.at(-1)?.result, "ok");
  });
});

describe("deploy app binary", () => {
  const manifest = () => binaryManifest("api");

  it("file program executable: ExecStart path absolut di current", async () => {
    await register("api");
    const archive = makeArchive(env.root, manifest(), BINARY_FILES, {}, { api: 0o755 });
    const fake = fakeSystem();
    await deploy({ paths: env.paths, sys: fake.sys, name: "api", sha: SHA1, archive, healthTimeoutMs: 5_000, stableMs: 0 });
    const app = appPaths(env.paths, "api");
    assert.ok(fs.readFileSync(app.dropIn, "utf8").includes(`ExecStart=${app.current}/api --port 4900`));
  });

  it("file program tanpa bit executable ditolak", async () => {
    await register("api");
    const archive = makeArchive(env.root, manifest(), BINARY_FILES, {}, { api: 0o644 });
    await assert.rejects(
      deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha: SHA1, archive, stableMs: 0 }),
      /file start "api" tidak dapat dijalankan user app-api \(izin 644\): release milik root, .*; tambahkan "chmod 755 api" di build/,
    );
  });

  it("file program tidak ada di paket ditolak", async () => {
    await register("api");
    const archive = makeArchive(env.root, manifest(), { other: "x" });
    await assert.rejects(
      deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha: SHA1, archive, stableMs: 0 }),
      /file start "api" tidak dapat dijalankan \(bukan file executable di paket\)/,
    );
  });

  // Release milik root:root (chown -R saat deploy): user app-<nama> hanya mendapat izin "lainnya".
  const ELF = { api: "\x7fELF palsu\n" };
  const deployApi = (/** @type {string} */ archive, sha = SHA1) =>
    deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha, archive, healthTimeoutMs: 5_000, stableMs: 0 });

  it("program yang hanya executable untuk pemilik (700) ditolak", async () => {
    await register("api");
    await assert.rejects(
      deployApi(makeArchive(env.root, manifest(), ELF, {}, { api: 0o700 })),
      /^DeployError: file start "api" tidak dapat dijalankan user app-api \(izin 700\): release milik root, jadi file harus dapat dijalankan semua user; tambahkan "chmod 755 api" di build$/,
    );
  });

  it("skrip #! 711 ditolak (harus bisa dibaca); program biasa 711 dan skrip 755 lolos", async () => {
    await register("api");
    await assert.rejects(
      deployApi(makeArchive(env.root, manifest(), BINARY_FILES, {}, { api: 0o711 })),
      /^DeployError: file start "api" tidak dapat dijalankan user app-api \(izin 711\): release milik root, jadi skrip #! harus dapat dibaca dan dijalankan semua user; tambahkan "chmod 755 api" di build$/,
    );
    await deployApi(makeArchive(env.root, manifest(), ELF, {}, { api: 0o711 }));
    await deployApi(makeArchive(env.root, manifest(), BINARY_FILES, {}, { api: 0o755 }), SHA2);
  });

  it("worker dan release memakai aturan yang sama", async () => {
    await register("api");
    const withWorker = binaryManifest("api", { workers: { jobs: { start: ["./jobs"] } } });
    await assert.rejects(
      deployApi(makeArchive(env.root, withWorker, { ...BINARY_FILES, jobs: "#!/bin/sh\n" }, {}, { api: 0o755, jobs: 0o750 })),
      /file workers\.jobs "jobs" tidak dapat dijalankan user app-api \(izin 750\)/,
    );
  });

  it("file program symlink ke luar paket ditolak", async () => {
    await register("api");
    const archive = makeArchive(env.root, manifest(), {}, { api: "/bin/sh" });
    await assert.rejects(
      deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha: SHA1, archive, stableMs: 0 }),
      /file start "api" menunjuk ke luar paket/,
    );
  });

  it("tidak memeriksa runtime", async () => {
    await register("api");
    const archive = makeArchive(env.root, manifest(), BINARY_FILES, {}, { api: 0o755 });
    const fake = fakeSystem();
    await deploy({ paths: env.paths, sys: fake.sys, name: "api", sha: SHA1, archive, healthTimeoutMs: 5_000, stableMs: 0 });
    assert.ok(!fake.calls.some((c) => c.includes("--version") || c.includes("/usr/bin/php")));
  });
});

describe("deploy app python", () => {
  it("service python3.<versi> dari vendor/, health check, Caddy reverse proxy", async () => {
    await register("tools");
    const fake = fakeSystem();
    await run("tools", SHA1, pythonManifest("tools", { memory: "350M" }), fake, PYTHON_FILES);
    const app = appPaths(env.paths, "tools");
    assert.ok(fake.calls.includes("/usr/bin/python3.12 --version"));
    const dropIn = fs.readFileSync(app.dropIn, "utf8");
    assert.match(dropIn, /^ExecStart=\/usr\/bin\/python3\.12 -m gunicorn --bind 127\.0\.0\.1:4700 tools_work\.web\.wsgi:app$/m);
    assert.match(dropIn, /^Environment=PYTHONPATH=vendor PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 MALLOC_ARENA_MAX=2$/m);
    assert.match(dropIn, /^MemoryMax=350M$/m);
    assert.ok(fake.calls.includes("systemctl restart app@tools.service"));
    assert.match(fs.readFileSync(app.site, "utf8"), /reverse_proxy 127\.0\.0\.1:4700/);
    assert.equal(readState(app, "tools").current?.sha, SHA1);
  });

  it("versi Python server beda atau tidak terpasang → ditolak sebelum app disentuh", async () => {
    await register("tools");
    const older = fakeSystem({ pythonVersion: "Python 3.11.9" });
    await assert.rejects(
      run("tools", SHA1, pythonManifest("tools"), older, PYTHON_FILES),
      /server belum memiliki Python 3\.12\. Jalankan: sudo shiplite runtime add python 3\.12/,
    );
    const missing = fakeSystem({ pythonVersion: null });
    await assert.rejects(
      run("tools", SHA1, pythonManifest("tools"), missing, PYTHON_FILES),
      /server belum memiliki Python 3\.12\. Jalankan: sudo shiplite runtime add python 3\.12/,
    );
    for (const fake of [older, missing]) assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")));
  });

  it("start berupa file .py harus ada di paket", async () => {
    await register("tools");
    const manifest = pythonManifest("tools", { start: ["python", "app.py"] });
    await assert.rejects(run("tools", SHA1, manifest, fakeSystem(), PYTHON_FILES), /file start "app\.py" tidak ada di paket/);
    await run("tools", SHA2, manifest, fakeSystem(), { ...PYTHON_FILES, "app.py": "print('hi')\n" });
  });
});

describe("deploy situs statis", () => {
  it("tanpa service systemd; Caddy menyajikan folder root", async () => {
    await register("situs");
    const fake = fakeSystem();
    const manifest = { name: "situs", type: "static", domains: ["contoh.com"], package: ["dist"], root: "dist" };
    await run("situs", SHA1, manifest, fake, { "dist/index.html": "<h1>hai</h1>" });
    const app = appPaths(env.paths, "situs");
    assert.match(fs.readFileSync(app.site, "utf8"), new RegExp(`root \\* ${app.current}/dist`));
    assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")));
    assert.equal(fs.existsSync(app.dropIn), false);
  });

  it("tanpa index.html ditolak", async () => {
    await register("situs");
    const manifest = { name: "situs", type: "static", domains: ["contoh.com"], package: ["dist"], root: "dist" };
    await assert.rejects(run("situs", SHA1, manifest, fakeSystem(), { "dist/a.html": "x" }), /index\.html/);
  });

  // Caddy file_server mengikuti symlink: tanpa cek ini, paket statis bisa menyajikan file apa pun
  // yang bisa dibaca user caddy (mis. private key TLS semua domain di /var/lib/caddy).
  const STATIC = { name: "situs", type: "static", domains: ["contoh.com"], package: ["dist"], root: "dist" };
  const INDEX = { "dist/index.html": "<h1>hai</h1>" };

  /**
   * @param {Record<string, string>} links
   */
  function runWithLinks(links) {
    const archive = makeArchive(env.root, STATIC, INDEX, links);
    return deploy({ paths: env.paths, sys: fakeSystem().sys, name: "situs", sha: SHA1, archive, healthTimeoutMs: 5_000, stableMs: 0 });
  }

  it("symlink ke luar release ditolak sebelum app disentuh", async () => {
    await register("situs");
    const outside = path.join(env.root, "rahasia.key");
    fs.writeFileSync(outside, "PRIVATE KEY");
    await assert.rejects(
      runWithLinks({ "dist/kunci.key": outside }),
      (error) => error instanceof DeployError && /symlink/.test(error.message) && /dist\/kunci\.key/.test(error.message),
    );
    const app = appPaths(env.paths, "situs");
    assert.equal(fs.existsSync(app.current), false);
    assert.equal(fs.existsSync(app.site), false);
  });

  it("symlink berantai yang keluar lewat '..' juga ditolak (dicek dengan path asli, bukan teks path)", async () => {
    await register("situs");
    // dist/a/b/naik → dist; dist/lolos → a/b/naik/../.. = folder releases/ (di luar release).
    await assert.rejects(
      runWithLinks({ "dist/a/b/naik": "../..", "dist/lolos": "a/b/naik/../.." }),
      (error) => error instanceof DeployError && /dist\/lolos/.test(error.message),
    );
  });

  it("symlink yang tetap di dalam release boleh", async () => {
    await register("situs");
    await runWithLinks({ "dist/terbaru.html": "index.html" });
    assert.equal(fs.existsSync(appPaths(env.paths, "situs").current), true);
  });
});

describe("judul commit (.shiplite-commit)", () => {
  /**
   * @param {string} content isi .shiplite-commit
   * @param {string} [sha]
   */
  function runTitled(content, sha = SHA1) {
    return run("words", sha, nodeManifest("words"), fakeSystem(), { ...NODE_FILES, ".shiplite-commit": content });
  }

  /** Folder release yang aktif. */
  const activeDir = (name = "words") => {
    const app = appPaths(env.paths, name);
    return path.join(app.dir, fs.readlinkSync(app.current));
  };
  const state = (name = "words") => readState(appPaths(env.paths, name), name);

  it("baris pertama masuk current dan history; berkasnya tidak tersisa di release", async () => {
    await register("words");
    await runTitled("  Perbaiki form login \r\nbaris kedua\n");
    assert.equal(state().current?.title, "Perbaiki form login");
    assert.equal(state().history.at(-1)?.title, "Perbaiki form login");
    assert.equal(fs.existsSync(path.join(activeDir(), ".shiplite-commit")), false);
  });

  it("karakter kontrol dan pembalik arah teks dibuang", async () => {
    await register("words");
    await runTitled("a\u001b[31mb\u0000c\td\u007fe\u009bf\u202eg\u2066h\u200fi\u061cj\n");
    assert.equal(state().current?.title, "a[31mbc defghij");
  });

  it("dipotong 120 karakter tanpa membelah pasangan surrogate", async () => {
    await register("words");
    await runTitled("x".repeat(500));
    assert.equal(state().current?.title, "x".repeat(120));
    await runTitled(`${"y".repeat(119)}😀z`, SHA2);
    assert.equal(state().current?.title, "y".repeat(119));
  });

  it("UTF-8 rusak tidak menggagalkan deploy; huruf terpotong di ujung dibuang", async () => {
    await register("words");
    const archiveDir = fs.mkdtempSync(path.join(env.root, "raw-"));
    fs.writeFileSync(path.join(archiveDir, "deploy.json"), JSON.stringify(nodeManifest("words")));
    for (const [file, content] of Object.entries(NODE_FILES)) {
      fs.mkdirSync(path.dirname(path.join(archiveDir, file)), { recursive: true });
      fs.writeFileSync(path.join(archiveDir, file), content);
    }
    // "é" = c3 a9; `cut -c` bisa menyisakan byte pertamanya saja.
    fs.writeFileSync(path.join(archiveDir, ".shiplite-commit"), Buffer.from([0x52, 0x69, 0x73, 0x65, 0x74, 0x20, 0xc3, 0x0a]));
    const archive = path.join(env.root, "raw.tgz");
    assert.equal(spawnSync("tar", ["-czf", archive, "-C", archiveDir, "."]).status, 0);
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: SHA1, archive, healthTimeoutMs: 5_000, stableMs: 0 });
    assert.equal(state().current?.title, "Riset");
  });

  it("tanpa berkas atau judul kosong → tanpa title, tanpa peringatan", async () => {
    await register("words");
    const fake = fakeSystem();
    await run("words", SHA1, nodeManifest("words"), fake);
    assert.equal("title" in (state().current ?? {}), false);
    await runTitled(" \u0001 \nbaris kedua\n", SHA2);
    assert.equal("title" in (state().current ?? {}), false);
    assert.ok(!fake.logs.some((l) => /judul|shiplite-commit|title/i.test(l)));
  });

  it("symlink diabaikan (target tidak dibaca dan tidak disentuh), linknya dihapus", async () => {
    await register("situs");
    const outside = path.join(env.root, "rahasia.txt");
    fs.writeFileSync(outside, "isi rahasia server\n");
    const folder = path.join(env.root, "folder-luar");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "tetap"), "x");
    const manifest = { name: "situs", type: "static", domains: ["contoh.com"], package: ["."], root: "." };
    for (const [sha, target] of /** @type {[string, string][]} */ ([[SHA1, outside], [SHA2, folder]])) {
      const archive = makeArchive(env.root, manifest, { "index.html": "hai" }, { ".shiplite-commit": target });
      await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "situs", sha, archive, healthTimeoutMs: 5_000, stableMs: 0 });
      assert.equal("title" in (state("situs").current ?? {}), false);
      assert.equal(fs.lstatSync(path.join(activeDir("situs"), ".shiplite-commit"), { throwIfNoEntry: false }), undefined);
    }
    assert.equal(fs.readFileSync(outside, "utf8"), "isi rahasia server\n");
    assert.equal(fs.existsSync(path.join(folder, "tetap")), true);
  });

  it("folder bernama .shiplite-commit: tanpa title, ikut dihapus", async () => {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem(), { ...NODE_FILES, ".shiplite-commit/isi": "x" });
    assert.equal("title" in (state().current ?? {}), false);
    assert.equal(fs.existsSync(path.join(activeDir(), ".shiplite-commit")), false);
  });

  it("deploy gagal tetap mencatat judul; rollback membawa judul versi itu", async () => {
    await register("words");
    await runTitled("versi satu");
    await runTitled("versi dua", SHA2);
    await assert.rejects(
      run("words", "c".repeat(40), nodeManifest("words"), fakeSystem({ health: () => 502 }), { ...NODE_FILES, ".shiplite-commit": "versi rusak" }),
    );
    assert.equal(state().history.at(-1)?.title, "versi rusak");
    await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "words", healthTimeoutMs: 5_000, stableMs: 0 });
    assert.equal(state().current?.title, "versi satu");
    assert.equal(state().previous?.title, "versi dua");
    assert.equal(state().history.at(-1)?.title, "versi satu");
  });
});

describe("isi paket yang tidak biasa", () => {
  const manifest = () => nodeManifest("words");
  const releases = () => fs.readdirSync(appPaths(env.paths, "words").releases);

  /**
   * Deploy paket biasa; `change` mengubah folder hasil ekstrak tepat sesudah tar, `tarArgs` menambah opsi tar.
   * @param {(dir: string) => void} change
   * @param {string[]} [tarArgs]
   */
  async function unpackedAs(change, tarArgs = []) {
    await register("words");
    const fake = fakeSystem({
      runHook: (cmd, args) => {
        if (cmd !== "tar") return undefined;
        const result = realRun(cmd, [...args, ...tarArgs]);
        change(args[args.indexOf("-C") + 1] ?? "");
        return result;
      },
    });
    return { fake, done: run("words", SHA1, manifest(), fake) };
  }

  it("FIFO di paket ditolak sebelum apa pun dibaca; folder ekstraknya dihapus, app lama tidak disentuh", async () => {
    for (const file of ["dist/pipa", ".shiplite-commit", "deploy.json"]) {
      const { fake, done } = await unpackedAs((dir) => {
        fs.rmSync(path.join(dir, file), { force: true });
        assert.equal(spawnSync("mkfifo", [path.join(dir, file)]).status, 0);
      });
      await assert.rejects(done, (/** @type {Error} */ e) => {
        assert.ok(e instanceof DeployError);
        assert.match(e.message, /paket hanya boleh berisi berkas biasa, folder, dan symlink/);
        assert.ok(e.message.includes(`${file} (FIFO)`), e.message);
        return true;
      });
      assert.deepEqual(releases(), []);
      assert.ok(!fake.calls.some((c) => c.startsWith("chown") || c.startsWith("systemctl")), fake.calls.join("\n"));
      fs.rmSync(appPaths(env.paths, "words").registration);
    }
  });

  it("FIFO sungguhan di dalam arsip juga ditolak", async () => {
    await register("words");
    const src = fs.mkdtempSync(path.join(env.root, "fifo-"));
    fs.writeFileSync(path.join(src, "deploy.json"), JSON.stringify(manifest()));
    assert.equal(spawnSync("mkfifo", [path.join(src, "pipa")]).status, 0);
    const archive = path.join(env.root, "fifo.tgz");
    assert.equal(spawnSync("tar", ["-czf", archive, "-C", src, "."]).status, 0);
    await assert.rejects(deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: SHA1, archive, stableMs: 0 }), /pipa \(FIFO\)/);
    assert.deepEqual(releases(), []);
  });

  it("socket ditolak; karakter kontrol di namanya tidak masuk log", async () => {
    const server = net.createServer();
    try {
      const { done } = await unpackedAs((dir) => {
        // Nama relatif: path socket paling panjang 107 byte.
        const cwd = process.cwd();
        process.chdir(dir);
        try {
          server.listen("s\u001b[2Jk");
        } finally {
          process.chdir(cwd);
        }
      });
      await assert.rejects(done, (/** @type {Error} */ e) => e.message.includes("s?[2Jk (socket)") && !e.message.includes("\u001b"));
      assert.deepEqual(releases(), []);
    } finally {
      server.close();
    }
  });

  it("selama diekstrak, paket ada di folder 700 yang tidak bisa dimasuki app", async () => {
    let mode = 0;
    const { done } = await unpackedAs((dir) => {
      mode = fs.statSync(path.dirname(dir)).mode & 0o777;
      assert.ok(path.dirname(dir).startsWith(appPaths(env.paths, "words").releases + path.sep), dir);
    });
    await done;
    assert.equal(mode, 0o700);
    assert.equal(releases().length, 1);
    assert.doesNotMatch(releases()[0] ?? "", /\.tmp$/);
  });

  it("bit setuid, setgid, dan sticky tidak pernah sampai ke release", async () => {
    const { done } = await unpackedAs((dir) => {
      fs.chmodSync(path.join(dir, "dist/server.js"), 0o6755);
      fs.chmodSync(path.join(dir, "package.json"), 0o2644);
      fs.chmodSync(path.join(dir, "dist"), 0o7755);
    });
    await done;
    const { current } = appPaths(env.paths, "words");
    const mode = (/** @type {string} */ file) => fs.statSync(path.join(current, file)).mode & 0o7777;
    assert.deepEqual(["dist/server.js", "package.json", "dist"].map(mode), [0o755, 0o644, 0o755]);
  });

  it("nama yang bukan UTF-8 ditolak: byte 0xFF tidak boleh lolos sebagai U+FFFD di sebelahnya", async () => {
    await register("situs");
    const outside = path.join(env.root, "var/lib/caddy");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "k"), "private key");
    const src = fs.mkdtempSync(path.join(env.root, "byte-"));
    fs.writeFileSync(path.join(src, "deploy.json"), JSON.stringify({ name: "situs", type: "static", domains: ["contoh.com"], package: ["."], root: "." }));
    fs.writeFileSync(path.join(src, "index.html"), "hai");
    // Dibaca sebagai teks, kedua folder bernama sama, dan yang diperiksa hanya yang tidak berbahaya.
    fs.mkdirSync(path.join(src, "\ufffd"));
    fs.writeFileSync(path.join(src, "\ufffd", "k"), "tidak berbahaya");
    const raw = Buffer.concat([Buffer.from(`${src}/`), Buffer.from([0xff])]);
    fs.mkdirSync(raw);
    fs.symlinkSync(path.join(outside, "k"), Buffer.concat([raw, Buffer.from("/k")]));
    const archive = path.join(env.root, "byte.tgz");
    assert.equal(spawnSync("tar", ["-czf", archive, "-C", src, "."]).status, 0);
    await assert.rejects(
      deploy({ paths: env.paths, sys: fakeSystem().sys, name: "situs", sha: SHA1, archive, stableMs: 0 }),
      (/** @type {Error} */ e) => e instanceof DeployError && e.message.includes("\ufffd (nama bukan UTF-8)"),
    );
    assert.deepEqual(fs.readdirSync(appPaths(env.paths, "situs").releases), []);
  });

  it("nama bukan UTF-8 ditolak untuk semua tipe, juga kalau berupa symlink", async () => {
    const name = Buffer.from([0x66, 0xe9]);
    const { done } = await unpackedAs((dir) => fs.symlinkSync("package.json", Buffer.concat([Buffer.from(`${dir}/dist/`), name])));
    await assert.rejects(done, /dist\/f\ufffd \(nama bukan UTF-8\)/);
    assert.deepEqual(releases(), []);
  });

  it("nama UTF-8 di luar ASCII, termasuk U+FFFD yang ditulis benar, tetap boleh", async () => {
    const { done } = await unpackedAs((dir) => {
      for (const name of ["café.txt", "cafe\u0301.txt", "日本.txt", "😀", "\ufffd"]) fs.writeFileSync(path.join(dir, name), "x");
    });
    await done;
    assert.equal(releases().length, 1);
  });

  it("deploy.json berupa symlink, folder, atau terlalu besar ditolak", async () => {
    const outside = path.join(env.root, "luar.json");
    fs.writeFileSync(outside, JSON.stringify(manifest()));
    /** @type {((file: string) => void)[]} */
    const cases = [
      (file) => fs.symlinkSync(outside, file),
      (file) => fs.mkdirSync(file),
      (file) => fs.writeFileSync(file, JSON.stringify(manifest()) + " ".repeat(1024 * 1024)),
    ];
    for (const make of cases) {
      const { done } = await unpackedAs((dir) => {
        fs.rmSync(path.join(dir, "deploy.json"));
        make(path.join(dir, "deploy.json"));
      });
      await assert.rejects(done, /deploy\.json di paket harus berkas biasa, paling besar 1 MB/);
      assert.deepEqual(releases(), []);
      fs.rmSync(appPaths(env.paths, "words").registration);
    }
  });
});

describe("deploy.json versi aktif yang tidak wajar (release lama)", () => {
  it("symlink, FIFO, terlalu besar, atau nama app lain → seperti tidak terbaca; daftar app lain tetap jalan", async () => {
    await register("words");
    await register("lain");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    await run("lain", SHA1, nodeManifest("lain", { port: 4301 }), fakeSystem());
    const file = path.join(appPaths(env.paths, "words").current, "deploy.json");
    const text = fs.readFileSync(file, "utf8");
    const elsewhere = path.join(appPaths(env.paths, "words").shared, "data", "deploy.json");
    fs.writeFileSync(elsewhere, text);
    /** @type {(() => void)[]} */
    const cases = [
      () => fs.symlinkSync(elsewhere, file),
      () => assert.equal(spawnSync("mkfifo", [file]).status, 0),
      () => fs.writeFileSync(file, text + " ".repeat(1024 * 1024)),
      () => fs.writeFileSync(file, JSON.stringify(nodeManifest("lain", { domains: ["rebut.example.com"] }))),
    ];
    for (const make of cases) {
      fs.rmSync(file);
      make();
      assert.equal(readActiveManifest(env.paths, "words"), null);
      const fake = fakeSystem();
      assert.equal(await main(["list"], { paths: env.paths, sys: fake.sys }), 0);
      const lines = fake.logs.join("\n");
      assert.match(lines, /^lain\s+node\s+active\s+4301/m);
      assert.match(lines, /^words\s/m);
    }
    fs.rmSync(file);
    fs.writeFileSync(file, text);
    assert.equal(readActiveManifest(env.paths, "words")?.name, "words");
  });
});

describe("rollback ke release dari sebelum pemeriksaan isi paket", () => {
  /** Dua versi; mengembalikan folder versi pertama, tujuan rollback. */
  async function twoVersions() {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    const { current } = appPaths(env.paths, "words");
    const first = fs.realpathSync(current);
    await run("words", SHA2, nodeManifest("words"), fakeSystem());
    return first;
  }
  const back = (/** @type {ReturnType<typeof fakeSystem>} */ fake) =>
    rollback({ paths: env.paths, sys: fake.sys, name: "words", healthTimeoutMs: 5_000, stableMs: 0 });

  it("node perangkat, FIFO, atau socket di dalamnya: ditolak, versi aktif tidak disentuh", async () => {
    const first = await twoVersions();
    const { current } = appPaths(env.paths, "words");
    const active = fs.readlinkSync(current);
    assert.equal(spawnSync("mkfifo", [path.join(first, "dist/pipa")]).status, 0);
    const fake = fakeSystem();
    await assert.rejects(back(fake), (/** @type {Error} */ e) => {
      assert.ok(e instanceof DeployError);
      assert.match(e.message, new RegExp(`rollback ditolak: release ${path.basename(first)} berisi`));
      assert.ok(e.message.includes("dist/pipa (FIFO)"), e.message);
      return true;
    });
    assert.equal(fs.readlinkSync(current), active);
    assert.ok(!fake.calls.some((c) => c.startsWith("systemctl")), fake.calls.join("\n"));
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA2);
  });

  it("release lama yang wajar tetap diterima: bit khusus dan nama bukan UTF-8 diabaikan, izinnya tidak diubah", async () => {
    const first = await twoVersions();
    fs.chmodSync(path.join(first, "dist"), 0o2755);
    fs.writeFileSync(Buffer.concat([Buffer.from(`${first}/`), Buffer.from([0x66, 0xe9])]), "x");
    await back(fakeSystem());
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA1);
    assert.equal(fs.statSync(path.join(first, "dist")).mode & 0o7777, 0o2755);
  });
});

describe("state.json", () => {
  it("hanya root yang boleh membaca (600), juga berkas dan sisa .tmp dari versi lama", async () => {
    await register("words");
    const app = appPaths(env.paths, "words");
    fs.writeFileSync(app.state, "{}", { mode: 0o644 });
    fs.writeFileSync(`${app.state}.tmp`, "sisa", { mode: 0o644 });
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    assert.equal(fs.statSync(app.state).mode & 0o777, 0o600);
    assert.equal(readState(app, "words").current?.sha, SHA1);
  });
});

describe("releaseName", () => {
  it("waktu UTC + 12 karakter sha", () => {
    assert.equal(releaseName(new Date("2026-11-24T10:05:09.000Z"), SHA1), "20261124100509-a1b2c3d4e5f6");
  });
});

describe("deploy + DNS Cloudflare", () => {
  const TOKEN = "cf-token-rahasia-123";
  const SERVER_IP = "203.0.113.10";

  /** @param {NonNullable<Parameters<typeof fakeCloudflare>[0]>} [opts] */
  function setupDns(opts = {}) {
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    return fakeCloudflare({ records: exampleZoneRecords(), ...opts });
  }

  /**
   * @param {string} sha
   * @param {string[]} domains
   * @param {ReturnType<typeof fakeSystem>} fake
   * @param {ReturnType<typeof fakeCloudflare>} cf
   */
  function runDns(sha, domains, fake, cf) {
    const archive = makeArchive(env.root, nodeManifest("words", { domains }), NODE_FILES);
    return deploy({ paths: env.paths, sys: fake.sys, name: "words", sha, archive, healthTimeoutMs: 5_000, stableMs: 0, cloudflare: cf.factory });
  }

  /** @param {ReturnType<typeof fakeCloudflare>} cf @param {string} name */
  const has = (cf, name) => cf.records.some((r) => r.name === name && r.type === "CNAME" && r.comment === "shiplite: app words");

  /** @param {ReturnType<typeof fakeSystem>} fake */
  const assertCleanLogs = (fake) => {
    const text = fake.logs.join("\n");
    assert.ok(!text.includes(SERVER_IP) && !text.includes(TOKEN), text);
  };

  it("deploy pertama membuat CNAME domain app, log tanpa IP dan token", async () => {
    await register("words");
    const cf = setupDns();
    const fake = fakeSystem();
    await runDns(SHA1, ["words.example.com"], fake, cf);
    assert.ok(has(cf, "words.example.com"));
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA1);
    assert.ok(fake.logs.some((l) => l.includes("[dns] words.example.com: dibuat")));
    assertCleanLogs(fake);
  });

  it("Caddy hears of a new domain only after the name servers know it; until then the old version is untouched", async () => {
    await register("words");
    const cf = setupDns({ zones: [{ id: "z1", name: "example.com", status: "active", nameServers: ["ada.ns.example.test"] }] });
    const site = appPaths(env.paths, "words").site;
    for (const [sha, domain, siteBefore] of /** @type {[string, string, string | null][]} */ ([[SHA1, "words.example.com", null], [SHA2, "baru.example.com", "words.example.com"]])) {
      const fake = fakeSystem();
      let asked = 0;
      const nameServers = {
        addresses: async () => ["192.0.2.1"],
        ask: async (/** @type {string} */ _address, /** @type {string} */ name) => {
          assert.ok(!fake.calls.some((c) => /^systemctl (restart|reload)/.test(c)), fake.calls.join("\n"));
          if (siteBefore === null) assert.ok(!fs.existsSync(site));
          else assert.ok(fs.readFileSync(site, "utf8").includes(siteBefore));
          if (name === domain) asked += 1;
          return name === domain && asked < 3 ? [] : ["192.0.2.80"];
        },
      };
      const archive = makeArchive(env.root, nodeManifest("words", { domains: [domain] }), NODE_FILES);
      await deploy({ paths: env.paths, sys: fake.sys, name: "words", sha, archive, healthTimeoutMs: 5_000, stableMs: 0, cloudflare: cf.factory, nameServers });
      assert.equal(asked, 3);
      assert.ok(fs.readFileSync(site, "utf8").includes(domain));
      assert.ok(fake.calls.includes("systemctl reload caddy"));
      assertCleanLogs(fake);
    }
  });

  it("the log names every domain that has no certificate yet, only after a deployment that worked", async () => {
    await register("words");
    const line = (/** @type {string} */ domain) => `[deploy] Sertifikat HTTPS untuk ${domain} sedang disiapkan; situs dapat dibuka setelah selesai, biasanya kurang dari satu menit.`;
    const lines = (/** @type {ReturnType<typeof fakeSystem>} */ fake) => fake.logs.filter((l) => l.includes("Sertifikat HTTPS"));
    const folder = path.join(env.paths.caddyCertificates, "acme-v02.api.letsencrypt.org-directory", "words.example.com");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "words.example.com.crt"), "cert");
    const cf = setupDns();
    const domains = ["words.example.com", "kata.example.com", "www.example.com"];
    const failed = fakeSystem({ health: () => 500 });
    await assert.rejects(runDns(SHA1, domains, failed, cf), DeployError);
    assert.deepEqual(lines(failed), []);
    const fake = fakeSystem();
    await runDns(SHA1, domains, fake, cf);
    assert.deepEqual(lines(fake), [line("kata.example.com"), line("www.example.com")]);
    assert.ok(fake.logs.at(-1)?.includes("aktif"), "still the last line");
  });

  it("SSL Flexible menolak deploy sebelum app disentuh; versi lama tetap aktif", async () => {
    await register("words");
    /** @type {Record<string, string>} */
    const ssl = { z1: "strict" };
    const cf = setupDns({ ssl });
    await runDns(SHA1, ["words.example.com"], fakeSystem(), cf);
    ssl.z1 = "flexible";
    const fake = fakeSystem();
    await assert.rejects(runDns(SHA2, ["words.example.com", "baru.example.com"], fake, cf), (/** @type {unknown} */ err) => err instanceof DeployError && /flexible/i.test(err.message));
    assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")));
    const app = appPaths(env.paths, "words");
    assert.equal(fs.readdirSync(app.releases).length, 1);
    assert.equal(readState(app, "words").current?.sha, SHA1);
    assert.ok(!has(cf, "baru.example.com"));
  });

  it("Cloudflare tidak bisa dihubungi: deploy tetap jalan, dengan peringatan dns-sync", async () => {
    await register("words");
    const cf = setupDns({ down: true });
    const fake = fakeSystem();
    await runDns(SHA1, ["words.example.com"], fake, cf);
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA1);
    assert.ok(fake.logs.some((l) => l.includes("sudo shiplite dns-sync words")));
    assertCleanLogs(fake);
  });

  it("tanpa dns.json: deploy seperti biasa, satu baris info", async () => {
    await register("words");
    const cf = fakeCloudflare();
    const fake = fakeSystem();
    await runDns(SHA1, ["words.example.com"], fake, cf);
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA1);
    assert.ok(fake.logs.some((l) => l.includes("belum diatur")));
    assert.deepEqual(cf.calls, []);
  });

  it("deploy dengan dns:false tidak memanggil Cloudflare sama sekali", async () => {
    await register("words");
    const cf = setupDns();
    const archive = makeArchive(env.root, nodeManifest("words", { domains: [] }), NODE_FILES);
    const fake = fakeSystem();
    await deploy({ paths: env.paths, sys: fake.sys, name: "words", sha: SHA1, archive, healthTimeoutMs: 5_000, stableMs: 0, cloudflare: cf.factory, dns: false });
    assert.deepEqual(cf.calls, []);
    assert.equal(readState(appPaths(env.paths, "words"), "words").current?.sha, SHA1);
    assert.ok(fake.logs.some((l) => l.includes("(node, tanpa domain)")));
  });

  it("deploy tanpa domain menghapus file situs lama app itu", async () => {
    await register("words");
    const site = appPaths(env.paths, "words").site;
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: SHA1, archive: makeArchive(env.root, nodeManifest("words", { domains: ["words.example.com"] }), NODE_FILES), stableMs: 0 });
    assert.ok(fs.existsSync(site));
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: SHA2, archive: makeArchive(env.root, nodeManifest("words", { domains: [] }), NODE_FILES), stableMs: 0, dns: false });
    assert.ok(!fs.existsSync(site));
  });

  it("domain yang dibuang dari deploy.json: record-nya dihapus setelah deploy berhasil", async () => {
    await register("words");
    const cf = setupDns();
    await runDns(SHA1, ["words.example.com", "kata.example.com"], fakeSystem(), cf);
    assert.ok(has(cf, "kata.example.com"));
    const fake = fakeSystem();
    await runDns(SHA2, ["words.example.com"], fake, cf);
    assert.ok(!has(cf, "kata.example.com"));
    assert.ok(has(cf, "words.example.com"));
    assertCleanLogs(fake);
  });

  it("deploy gagal health check: record baru tetap ada, record lama tidak dihapus", async () => {
    await register("words");
    const cf = setupDns();
    await runDns(SHA1, ["words.example.com", "kata.example.com"], fakeSystem(), cf);
    const failing = fakeSystem({ health: () => 500 });
    await assert.rejects(runDns(SHA2, ["words.example.com", "baru.example.com"], failing, cf));
    assert.ok(has(cf, "baru.example.com"));
    assert.ok(has(cf, "kata.example.com"));
  });

  it("rollback tidak memanggil Cloudflare; domain yang kembali diberi saran dns-sync", async () => {
    await register("words");
    const cf = setupDns();
    await runDns(SHA1, ["words.example.com", "kata.example.com"], fakeSystem(), cf);
    await runDns(SHA2, ["words.example.com"], fakeSystem(), cf);
    const before = cf.calls.length;
    const fake = fakeSystem();
    await rollback({ paths: env.paths, sys: fake.sys, name: "words", healthTimeoutMs: 5_000, stableMs: 0, cloudflare: cf.factory });
    assert.equal(cf.calls.length, before);
    assert.ok(fake.logs.some((l) => l.includes("kata.example.com") && l.includes("sudo shiplite dns-sync words")));
  });
});

describe("workers dan release", () => {
  const QUEUE = { queue: { start: ["php", "artisan", "queue:work", "--max-time=3600"] } };
  const MAIL = { mail: { start: ["php", "artisan", "mail:work"] } };
  const workerDropIn = (/** @type {string} */ worker) =>
    path.join(env.paths.systemdDir, `app-worker@toko:${worker}.service.d`, "10-deploy.conf");

  it("worker dipasang: drop-in per worker, enable, restart, user app", async () => {
    await register("toko");
    const fake = fakeSystem();
    await run("toko", SHA1, phpManifest("toko", { workers: QUEUE }), fake, PHP_FILES);
    const dropIn = fs.readFileSync(workerDropIn("queue"), "utf8");
    assert.ok(dropIn.includes("User=app-toko"));
    const own = appPaths(env.paths, "toko").dir;
    assert.ok(dropIn.includes(`ProtectProc=invisible\nTemporaryFileSystem=${env.paths.apps}:ro\nBindReadOnlyPaths=${own}\n`), dropIn);
    assert.ok(dropIn.includes(`ExecStart=/usr/bin/php8.4 artisan queue:work --max-time=3600\n`), dropIn);
    assert.ok(dropIn.includes(`Environment=PHP_BINARY=/usr/bin/php8.4 PHPRC=${appPaths(env.paths, "toko").current}/.shiplite\n`), dropIn);
    assert.ok(fake.calls.includes("systemctl enable --quiet app-worker@toko:queue.service"));
    assert.ok(fake.calls.includes("systemctl restart app-worker@toko:queue.service"));
  });

  it("Caddy di-reload sebelum worker di-restart", async () => {
    await register("toko");
    const fake = fakeSystem();
    await run("toko", SHA1, phpManifest("toko", { workers: QUEUE }), fake, PHP_FILES);
    const reload = fake.calls.indexOf("systemctl reload caddy");
    const restart = fake.calls.indexOf("systemctl restart app-worker@toko:queue.service");
    assert.ok(reload >= 0 && restart > reload, fake.calls.join("\n"));
  });

  it("worker yang dihapus dari deploy.json dihentikan dan drop-in-nya dibuang", async () => {
    await register("toko");
    await run("toko", SHA1, phpManifest("toko", { workers: { ...QUEUE, ...MAIL } }), fakeSystem(), PHP_FILES);
    assert.ok(fs.existsSync(workerDropIn("mail")));
    const fake = fakeSystem();
    await run("toko", SHA2, phpManifest("toko", { workers: QUEUE }), fake, PHP_FILES);
    assert.equal(fs.existsSync(path.dirname(workerDropIn("mail"))), false);
    assert.ok(fs.existsSync(workerDropIn("queue")));
    assert.ok(fake.calls.includes("systemctl disable --now --quiet app-worker@toko:mail.service"));
  });

  it("worker mati setelah start → app dan worker kembali ke release sebelumnya", async () => {
    await register("toko");
    await run("toko", SHA1, phpManifest("toko", { workers: QUEUE }), fakeSystem(), PHP_FILES);
    const app = appPaths(env.paths, "toko");
    const oldDropIn = fs.readFileSync(workerDropIn("queue"), "utf8");
    const oldCurrent = fs.readlinkSync(app.current);
    const trace = Array.from({ length: 50 }, (_, i) => `#${i} /srv/apps/toko/current/a.php(${i}): run()`);
    const fake = fakeSystem({
      restarts: (u) => (u.startsWith("app-worker@") ? 1 : 0),
      runHook: (cmd, args) => (cmd === "journalctl" ? { status: 0, stdout: ["PHP Fatal error: antrean", ...(args.includes("400") ? trace : trace.slice(-39)), ""].join("\n"), stderr: "" } : undefined),
    });
    await assert.rejects(
      run("toko", SHA2, phpManifest("toko", { workers: { queue: { start: ["php", "artisan", "queue:work"], memory: "200M" } } }), fake, PHP_FILES),
      /worker queue berhenti setelah start \(sudo shiplite logs toko --worker queue\)/,
    );
    const at = fake.logs.indexOf("[deploy] log terakhir app-worker@toko:queue.service:");
    assert.equal(fake.logs[at + 1], "PHP Fatal error: antrean");
    assert.match(fake.logs[at + 2] ?? "", /tidak ditampilkan\. .*: sudo shiplite logs toko --worker queue$/);
    assert.equal(fs.readlinkSync(app.current), oldCurrent);
    assert.equal(fs.readFileSync(workerDropIn("queue"), "utf8"), oldDropIn);
    assert.equal(readState(app, "toko").history.at(-1)?.result, "failed");
  });

  it("release dijalankan sebelum versi baru aktif, di folder release baru", async () => {
    await register("toko");
    const fake = fakeSystem();
    await run("toko", SHA1, phpManifest("toko", { release: ["php", "artisan", "migrate", "--force"] }), fake, PHP_FILES);
    const app = appPaths(env.paths, "toko");
    const runIndex = fake.calls.findIndex((c) => c.startsWith("systemd-run "));
    const restartIndex = fake.calls.indexOf("systemctl restart app@toko.service");
    assert.ok(runIndex >= 0 && runIndex < restartIndex, fake.calls.join("\n"));
    const call = fake.calls[runIndex] ?? "";
    assert.ok(call.includes(`WorkingDirectory=${app.releases}${path.sep}`), call);
    assert.ok(call.includes("RuntimeMaxSec=600"), call);
    assert.ok(call.includes("--uid=app-toko"), call);
    assert.ok(call.includes(` --property TemporaryFileSystem=${env.paths.apps}:ro --property BindPaths=${app.dir} `), call);
    assert.ok(call.includes(` --setenv=PHP_BINARY=/usr/bin/php8.4 `), call);
    assert.ok(call.endsWith(` -- /usr/bin/php8.4 artisan migrate --force`), call);
    assert.ok(fake.logs.some((l) => l.startsWith("[release] $ php artisan migrate --force")));
  });

  it("release gagal → deploy dibatalkan, app lama tidak disentuh", async () => {
    await register("toko");
    await run("toko", SHA1, phpManifest("toko"), fakeSystem(), PHP_FILES);
    const app = appPaths(env.paths, "toko");
    const oldCurrent = fs.readlinkSync(app.current);
    const releases = fs.readdirSync(app.releases).length;
    const fake = fakeSystem({
      runHook: (cmd) => (cmd === "systemd-run" ? { status: 1, stdout: "", stderr: "SQLSTATE gagal\n" } : undefined),
    });
    await assert.rejects(
      run("toko", SHA2, phpManifest("toko", { release: ["php", "artisan", "migrate"] }), fake, PHP_FILES),
      /perintah release gagal \(kode 1\); versi lama tetap berjalan/,
    );
    assert.equal(fs.readlinkSync(app.current), oldCurrent);
    assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart app@")));
    assert.equal(fs.readdirSync(app.releases).length, releases);
    assert.equal(readState(app, "toko").history.at(-1)?.result, "failed");
    assert.ok(fake.logs.some((l) => l.includes("[release] SQLSTATE gagal")));
  });

  it("rollback mengembalikan daftar worker release sebelumnya", async () => {
    await register("toko");
    await run("toko", SHA1, phpManifest("toko", { workers: QUEUE }), fakeSystem(), PHP_FILES);
    await run("toko", SHA2, phpManifest("toko", { workers: { ...QUEUE, ...MAIL } }), fakeSystem(), PHP_FILES);
    assert.ok(fs.existsSync(workerDropIn("mail")));
    await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "toko", healthTimeoutMs: 5_000, stableMs: 0 });
    assert.equal(fs.existsSync(path.dirname(workerDropIn("mail"))), false);
    assert.ok(fs.existsSync(workerDropIn("queue")));
  });

  it("restart app menyalakan ulang worker", async () => {
    await register("toko");
    await run("toko", SHA1, phpManifest("toko", { workers: QUEUE }), fakeSystem(), PHP_FILES);
    const fake = fakeSystem();
    await restartApp({ paths: env.paths, sys: fake.sys, name: "toko", healthTimeoutMs: 5_000, stableMs: 0 });
    assert.ok(fake.calls.includes("systemctl restart app-worker@toko:queue.service"));
  });

  it("app tanpa workers dan release tidak memanggil systemd-run maupun app-worker", async () => {
    await register("words");
    const fake = fakeSystem();
    await run("words", SHA1, nodeManifest("words"), fake);
    assert.ok(!fake.calls.some((c) => (c.startsWith("systemd-run") && !c.includes("--unit=shiplite-measure-main ")) || c.includes("app-worker")), fake.calls.join("\n"));
  });

  it("file worker tidak ada di paket ditolak dengan label workers.<nama>", async () => {
    await register("toko");
    const manifest = phpManifest("toko", { workers: { queue: { start: ["php", "worker.php"] } } });
    await assert.rejects(run("toko", SHA1, manifest, fakeSystem(), PHP_FILES), /file workers\.queue "worker\.php" tidak ada di paket/);
  });

  it("app binary: file release tanpa bit executable ditolak dengan label release", async () => {
    await register("api");
    const archive = makeArchive(env.root, binaryManifest("api", { release: ["./migrate"] }), { ...BINARY_FILES, migrate: "#!/bin/sh\n" }, {}, { api: 0o755, migrate: 0o644 });
    await assert.rejects(
      deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha: SHA1, archive, stableMs: 0 }),
      /file release "migrate" tidak dapat dijalankan/,
    );
  });
});

describe("deploying to a frozen space", () => {
  it("refused inside the lock, also when the space is frozen during the wait or the download; nothing changes", async () => {
    const c = { paths: env.paths, sys: fakeSystem().sys };
    const { id } = await createSpace(c, { name: "Budi", limits: null });
    createAppAccount(c, "toko", { space: id });
    await run("toko", SHA1, nodeManifest("toko"), fakeSystem());
    const app = appPaths(env.paths, "toko");
    const before = [fs.readFileSync(app.state, "utf8"), fs.readdirSync(app.releases), fs.readlinkSync(app.current)];

    const free = holdLock(app.lock, "restart");
    const fake = fakeSystem();
    let waited = 0;
    fake.sys.sleep = async () => {
      waited += 1;
      if (waited > 1) return;
      await updateSpace(c, id, { frozen: true });
      free();
    };
    await assert.rejects(run("toko", SHA2, nodeManifest("toko"), fake), (/** @type {Error} */ e) => e instanceof DeployError && /sedang dibekukan.*pengelola server/.test(e.message));
    assert.equal(waited, 1);
    assert.deepEqual(fake.calls, []);
    for (const work of [rollback, restartApp]) await assert.rejects(work({ ...c, name: "toko" }), /sedang dibekukan/);
    assert.deepEqual([fs.readFileSync(app.state, "utf8"), fs.readdirSync(app.releases), fs.readlinkSync(app.current)], before);

    await updateSpace(c, id, { frozen: false });
    await run("toko", SHA2, nodeManifest("toko"), fakeSystem());
  });
});

describe("a domain that several apps answer: who may join", () => {
  const SHOP = "shop.example.com";
  const REPO = { id: 7, fullName: "contoh/shop" };
  const shop = nodeManifest("shop", { domains: [SHOP], port: 4301 });
  const part = (/** @type {string} */ name, paths = ["/login"]) => nodeManifest(name, { domains: [SHOP], port: 4302, paths });
  const sites = () => Object.fromEntries(fs.readdirSync(env.paths.caddySites).map((file) => [file, fs.readFileSync(path.join(env.paths.caddySites, file), "utf8")]));

  it("the key of another app is not enough, whatever its deploy.json says", async () => {
    await register("shop");
    await register("evil");
    await run("shop", SHA1, shop, fakeSystem());
    const before = sites();
    await assert.rejects(run("evil", SHA2, part("evil"), fakeSystem()), /domain shop\.example\.com sudah dipakai aplikasi "shop", yang tidak berasal dari repositori yang sama.*domain-share evil shop\.example\.com/);
    assert.deepEqual(sites(), before);
    assert.equal(readActiveManifest(env.paths, "evil"), null);
    // Nor may it take the rest of a domain of which the other one answers a part.
    await run("shop", SHA2, part("shop", ["/api"]), fakeSystem());
    await assert.rejects(run("evil", SHA2, nodeManifest("evil", { domains: [SHOP], port: 4302 }), fakeSystem()), /sudah dipakai aplikasi "shop"/);
    // Another repository does not help.
    writeAppOrigin(env.paths, "shop", { repo: REPO });
    writeAppOrigin(env.paths, "evil", { repo: { id: 8, fullName: "contoh/evil" } });
    await assert.rejects(run("evil", SHA2, part("evil"), fakeSystem()), /sudah dipakai aplikasi "shop"/);
  });

  it("apps of one repository may, and what is shared stays shared", async () => {
    for (const name of ["shop", "shop-api"]) {
      await register(name);
      writeAppOrigin(env.paths, name, { repo: REPO });
    }
    await run("shop", SHA1, shop, fakeSystem());
    await run("shop-api", SHA1, part("shop-api"), fakeSystem());
    for (const name of ["shop", "shop-api"]) writeAppOrigin(env.paths, name, { repo: null });
    await run("shop-api", SHA2, part("shop-api", ["/api"]), fakeSystem());
    await run("shop", SHA2, shop, fakeSystem());
  });

  it("without a common repository root allows it for one app and one domain, and can take that back", async () => {
    await register("shop");
    await register("shop-api");
    await run("shop", SHA1, shop, fakeSystem());
    const share = (/** @type {string[]} */ ...args) => main(["domain-share", ...args], { paths: env.paths, sys: fakeSystem().sys });
    assert.equal(await share("shop-api"), 1);
    assert.equal(await share("shop-api", "not a domain"), 1);
    assert.equal(await share("nobody", SHOP), 1);
    assert.equal(await share("shop-api", SHOP), 0);
    assert.equal(await share("shop-api", SHOP, "--stop"), 0);
    await assert.rejects(run("shop-api", SHA1, part("shop-api"), fakeSystem()), /sudah dipakai aplikasi "shop"/);
    assert.equal(await share("shop-api", SHOP), 0);
    await run("shop-api", SHA1, part("shop-api"), fakeSystem());
  });

  for (const [what, evilPaths, ownerPaths] of /** @type {[string, string[] | undefined, string[] | undefined][]} */ ([
    ["both a part of it", ["/api"], ["/api"]],
    ["the whole of it, the owner a part", undefined, ["/api"]],
    ["a part of it, the owner the whole", ["/api"], undefined],
  ])) {
    it(`a deployment that fails takes no domain back that another space has by now: it had ${what}`, async () => {
      const { id } = await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Budi", limits: null });
      createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, "evil", { space: id });
      await register("shop");
      const old = nodeManifest("evil", { domains: [SHOP], port: 4302, ...(evilPaths && { paths: evilPaths }) });
      await run("evil", SHA1, old, fakeSystem());
      const fake = fakeSystem();
      /** @type {{ active: boolean, sites: Record<string, string> } | null} */
      let owner = null;
      const sys = {
        ...fake.sys,
        httpStatus: async () => {
          if (owner === null) {
            const active = await run("shop", SHA2, { ...shop, ...(ownerPaths && { paths: ownerPaths }) }, fakeSystem()).then(() => true, () => false);
            owner = { active, sites: sites() };
          }
          return 500;
        },
      };
      await assert.rejects(run("evil", SHA2, nodeManifest("evil", { domains: ["other.example.net"], port: 4302 }), { ...fake, sys }));
      const seen = /** @type {{ active: boolean, sites: Record<string, string> } | null} */ (owner);
      // Either the owner got it, and keeps it; or was refused while the old site was there, and evil is as it was.
      const answers = Object.values(sites()).filter((text) => text.includes(SHOP) && text.includes(seen?.active ? "127.0.0.1:4301" : "127.0.0.1:4302"));
      assert.equal(answers.length, 1, JSON.stringify(sites(), null, 1));
      if (seen?.active) assert.ok(Object.entries(seen.sites).filter(([, text]) => text.includes("127.0.0.1:4301")).every(([file, text]) => sites()[file] === text));
    });
  }
});

describe("every deployment that fails is recorded", () => {
  const PAGE = { name: "toko", type: "static", domains: ["toko.example.com"], package: ["index.html"], root: "." };
  const app = () => appPaths(env.paths, "toko");
  const history = () => readState(app(), "toko").history;
  const entries = () => readFailures(env.paths, "toko").entries;
  /** What a visitor gets: the version, its service and its site. */
  const running = () => [fs.readlinkSync(app().current), fs.readFileSync(app().dropIn, "utf8"), fs.readFileSync(app().site, "utf8"), readState(app(), "toko").current, readState(app(), "toko").previous];
  /** The error of a deployment that must fail. @param {Promise<unknown>} result @returns {Promise<Error>} */
  const errorOf = (result) => result.then(() => assert.fail("it did not fail"), (error) => error);
  /** @param {Parameters<typeof fakeSystem>[0]} [options] what goes to the journal is in `journal` */
  const system = (options = {}) => {
    /** @type {string[]} */
    const journal = [];
    const fake = fakeSystem({ ...options, runHook: (cmd, args, opts) => (cmd === "logger" && journal.push(opts?.input ?? ""), options.runHook?.(cmd, args, opts)) });
    return { ...fake, journal };
  };

  /** @type {[string, RegExp, string | null, () => Promise<unknown>][]} */
  const refusals = [
    ["variables that are not filled in", /^env belum diisi: LLM_API_KEY \(sudo shiplite env toko\)$/, "variables-missing", () => run("toko", SHA2, nodeManifest("toko", { required_env: ["LLM_API_KEY"] }), fakeSystem())],
    ["a language that is not installed", /^server belum memiliki Node 24\. Jalankan: sudo shiplite runtime add node 24$/, "runtime-missing", () => run("toko", SHA2, nodeManifest("toko"), fakeSystem({ nodeVersion: null }))],
    ["a domain that another aplikasi has", /^bentrok dengan aplikasi lain:/, "domain-or-port-taken", async () => {
      await register("lain");
      await run("lain", SHA1, nodeManifest("lain", { port: 4301 }), fakeSystem());
      return run("toko", SHA2, nodeManifest("toko", { domains: ["lain.example.com"] }), fakeSystem());
    }],
    ["a part of a domain that another aplikasi has", /^bentrok dengan aplikasi lain:\n {2}- alamat lain\.example\.com\/api sudah dipakai aplikasi "lain"$/, "domain-or-port-taken", async () => {
      await register("lain");
      await run("lain", SHA1, nodeManifest("lain", { port: 4301, paths: ["/api"] }), fakeSystem());
      return run("toko", SHA2, nodeManifest("toko", { domains: ["lain.example.com"], paths: ["/api"] }), fakeSystem());
    }],
    ["no index.html", /^tidak ada \.\/index\.html di paket$/, "entry-file-missing", () => run("toko", SHA2, PAGE, fakeSystem(), { "about.html": "x" })],
    ["a DNS record that is not ours", /^DNS ditolak:/, "dns-conflict", () => {
      writeDnsConfig(env.paths, { apiToken: "cf-token-uji", originIp: "203.0.113.10" });
      const records = [{ zoneId: "z1", id: "own", type: "A", name: "toko.example.com", content: "198.51.100.7", proxied: false, comment: null }];
      const archive = makeArchive(env.root, nodeManifest("toko"), NODE_FILES);
      return deploy({ paths: env.paths, sys: fakeSystem().sys, name: "toko", sha: SHA2, archive, stableMs: 0, cloudflare: fakeCloudflare({ records }).factory });
    }],
    ["a full disk", /No space left on device/, "disk-full", () => {
      const full = { status: 2, stdout: "", stderr: "tar: ./dist/server.js: Cannot write: No space left on device\ntar: Exiting with failure status due to previous errors\n" };
      return run("toko", SHA2, nodeManifest("toko"), fakeSystem({ runHook: (cmd) => (cmd === "tar" ? full : undefined) }));
    }],
  ];
  for (const [what, message, rule, fail] of refusals) {
    it(`refused before the installation: ${what}`, async () => {
      await register("toko");
      await run("toko", SHA1, nodeManifest("toko"), fakeSystem());
      const before = running();
      const error = await errorOf(fail());
      assert.match(error.message, message);
      assert.deepEqual(history().map(({ result, sha }) => [result, sha]), [["ok", SHA1], ["failed", SHA2]]);
      const last = history().at(-1);
      assert.match(last?.release ?? "", /^\d{14}-b2c3d4e5f6a7$/);
      assert.equal(last?.error, error.message.slice(0, 300));
      const [entry, ...others] = entries();
      assert.deepEqual(others, []);
      assert.deepEqual([entry?.source, entry?.sha, entry?.at, entry?.rule, entry?.count], ["server", SHA2, last?.at, rule, 1]);
      assert.ok(entry?.evidence.join("\n").includes(error.message.split("\n")[0] ?? "-"));
      assert.deepEqual(running(), before);
      assert.equal(fs.readdirSync(app().releases).length, 1);
      assert.equal(fs.statSync(app().failures).mode & 0o777, 0o600);
    });
  }

  it("the space has no room on the disk: recorded, though nothing was unpacked", async () => {
    const c = { paths: env.paths, sys: fakeSystem().sys };
    const { id } = await createSpace(c, { name: "Budi", limits: { memoryMb: 512, diskMb: 100 } });
    createAppAccount(c, "toko", { space: id });
    const used = { status: 0, stdout: `${200 * 1024 * 1024}\ttotal\n`, stderr: "" };
    const fake = system({ runHook: (_cmd, args) => (args.includes("du") ? used : undefined) });
    const error = await errorOf(run("toko", SHA1, nodeManifest("toko"), fake));
    assert.match(error.message, /^jatah disk habis/);
    assert.ok(!fake.calls.some((call) => call.startsWith("tar")));
    assert.equal(history().at(-1)?.error, error.message.slice(0, 300));
    assert.deepEqual(entries().map(({ rule }) => rule), ["disk-quota"]);
  });

  it("a refused version has the title of its commit, does no harm to going back, and a version that works ends it", async () => {
    await register("toko");
    const fake = fakeSystem(); // one clock for all of them
    await run("toko", SHA1, nodeManifest("toko"), fake);
    await run("toko", SHA2, nodeManifest("toko"), fake);
    const [first] = history();
    const refuse = () => errorOf(run("toko", SHA2, nodeManifest("toko", { required_env: ["A_KEY"] }), fake, { ...NODE_FILES, ".shiplite-commit": "Tambah pembayaran\n" }));
    await refuse();
    assert.equal(history().at(-1)?.title, "Tambah pembayaran");
    assert.equal(openFailure(env.paths, "toko")?.title, "Tambah pembayaran");
    for (let i = 0; i < 4; i++) await refuse();
    assert.equal(entries()[0]?.count, 5);
    const later = fakeSystem();
    const { now } = later.sys;
    later.sys.now = () => new Date(now().getTime() + 3600_000);
    await rollback({ paths: env.paths, sys: later.sys, name: "toko", healthTimeoutMs: 5_000, stableMs: 0 });
    assert.equal(fs.readlinkSync(app().current), `releases/${first?.release}`);
    assert.equal(openFailure(env.paths, "toko"), null);
    assert.equal(entries().length, 1);
  });

  it("without the lock of the app only failures.json is written: the history belongs to who has the lock", async () => {
    await register("toko");
    await run("toko", SHA1, nodeManifest("toko"), fakeSystem());
    const state = fs.readFileSync(app().state, "utf8");
    for (const [kind, message] of [["deploy", "deployment lain untuk aplikasi ini sedang berjalan; coba lagi nanti"], ["restore", "aplikasi sedang dikerjakan (restore); coba lagi nanti"]]) {
      const free = holdLock(app().lock, kind ?? "");
      const error = await errorOf(run("toko", SHA2, nodeManifest("toko"), fakeSystem()));
      assert.equal(error.message, message);
      assert.equal(lockHolder(app().lock), kind);
      free();
      assert.equal(fs.readFileSync(app().state, "utf8"), state);
      assert.equal(entries().at(-1)?.sha, SHA2);
      assert.deepEqual(entries().at(-1)?.evidence, [message]);
    }
  });

  it("a failure to record it does not change the error, and the old version comes back", async () => {
    await register("toko");
    await run("toko", SHA1, nodeManifest("toko"), fakeSystem());
    const before = running();
    // Neither file can be replaced.
    fs.mkdirSync(app().failures);
    fs.mkdirSync(path.join(`${app().state}.tmp`, "x"), { recursive: true });
    const refused = system();
    assert.match((await errorOf(run("toko", SHA2, nodeManifest("toko", { required_env: ["A_KEY"] }), refused))).message, /^env belum diisi: A_KEY/);
    const failed = system({ health: () => 502 });
    const error = await errorOf(run("toko", SHA2, nodeManifest("toko"), failed));
    assert.ok(error instanceof DeployError);
    assert.match(error.message, /menjawab HTTP 502, bukan 200 sampai 399$/);
    for (const { journal } of [refused, failed]) {
      assert.equal(journal.length, 2);
      assert.match(journal[0] ?? "", /^\[deploy\] toko: riwayat tidak dapat ditulis: /);
      assert.match(journal[1] ?? "", /^\[failures\] toko: kegagalan tidak dicatat: /);
    }
    assert.deepEqual(running(), before);
    assert.equal(failed.calls.filter((call) => call === "systemctl restart app@toko.service").length, 2);
    assert.equal(lockHolder(app().lock), null);
  });

  it("the state of the service is read before the old version comes back, and its log is evidence without secrets", async () => {
    await register("toko", "APP_SECRET=nilai-penanda-1\n");
    await run("toko", SHA1, nodeManifest("toko"), fakeSystem());
    const processes = fakeProcesses(env.root);
    processes.set("app@toko.service", [{ exe: "/opt/runtimes/node/24/bin/node" }]); // 101
    processes.set("app@lain.service", [{ exe: "/opt/runtimes/node/24/bin/node" }]); // 102
    const sockets = ['LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=101,fd=21))', 'LISTEN 0 511 127.0.0.1:4302 0.0.0.0:* users:(("node",pid=102,fd=21))'].join("\n");
    const fake = system({
      health: () => 0,
      runHook: (cmd, args) => {
        const ok = (/** @type {string} */ stdout) => ({ status: 0, stdout, stderr: "" });
        if (args.includes("ss")) return ok(sockets);
        if (args.includes("Result,ExecMainStatus,ControlGroup")) return ok("Result=success\nExecMainStatus=0\nControlGroup=/system.slice/app@toko.service\n");
        if (cmd === "journalctl") return ok("Error: kunci nilai-penanda-1 dipakai\nListening on http://127.0.0.1:3000\n");
        return undefined;
      },
    });
    await assert.rejects(run("toko", SHA2, nodeManifest("toko"), fake), /tidak menjawab dalam 5 detik$/);
    const asked = fake.calls.indexOf("timeout 5 ss -ltnHp");
    const restarts = fake.calls.flatMap((call, i) => (call === "systemctl restart app@toko.service" ? [i] : []));
    assert.equal(restarts.length, 2);
    assert.ok(asked > (restarts[0] ?? 0) && asked < (restarts[1] ?? 0));
    const [entry] = entries();
    assert.equal(entry?.rule, "wrong-port");
    assert.match(JSON.stringify(entry?.values), /3000/);
    assert.doesNotMatch(JSON.stringify(entry?.values), /4302/);
    assert.ok(fake.logs.some((line) => line.includes("nilai-penanda-1")), "the log of the deployment itself is as before");
    assert.ok(!fs.readFileSync(app().failures, "utf8").includes("nilai-penanda"));
  });

  it("the release command that fails is recorded with what it wrote", async () => {
    await register("toko");
    const fake = fakeSystem({ runHook: (cmd) => (cmd === "systemd-run" ? { status: 1, stdout: "", stderr: "Error: kolom aneh tidak dikenal\n" } : undefined) });
    await assert.rejects(run("toko", SHA1, nodeManifest("toko", { release: ["node", "dist/server.js"] }), fake), /^DeployError: perintah release gagal \(kode 1\); versi lama tetap berjalan$/);
    const [entry] = entries();
    assert.equal(entry?.at, history().at(-1)?.at);
    assert.match(entry?.evidence.join("\n") ?? "", /kolom aneh tidak dikenal/);
  });

  it("a frozen space: recorded, but nothing of the log", async () => {
    const c = { paths: env.paths, sys: fakeSystem().sys };
    const { id } = await createSpace(c, { name: "Budi", limits: null });
    createAppAccount(c, "toko", { space: id });
    const spaces = fs.readFileSync(env.paths.spaces, "utf8");
    // Frozen while its command runs, which writes something first.
    const fake = fakeSystem({
      runHook: (cmd) => {
        if (cmd !== "systemd-run") return undefined;
        const list = JSON.parse(spaces);
        list.spaces.find((/** @type {{ id: string }} */ space) => space.id === id).frozen = true;
        fs.writeFileSync(env.paths.spaces, JSON.stringify(list));
        return { status: 0, stdout: "Error: isi log aplikasi\n", stderr: "" };
      },
    });
    await assert.rejects(run("toko", SHA1, nodeManifest("toko", { release: ["node", "dist/server.js"] }), fake), /dihentikan karena ruang dibekukan/);
    assert.deepEqual(entries().map(({ sha, evidence }) => [sha, evidence]), [[SHA1, []]]);
    // Refused before anything was done: as everything else in a frozen space, it leaves no trace.
    await assert.rejects(run("toko", SHA2, nodeManifest("toko"), fake), /sedang dibekukan/);
    assert.equal(entries().length, 1);
    assert.ok(!fs.readFileSync(app().failures, "utf8").includes("isi log"));
    assert.equal(history().length, 1);
  });

  /** One run of the app; ends: the result, and after one that is not "success" systemd starts it again. @typedef {{ app: string[], ends?: string }} Run */

  /**
   * The journal of a server on which toko is started: what systemd 255 writes, in its order, and the lines of the app.
   * @param {Run[][]} starts by Shiplite, one after the other: that run, and those that systemd made after it
   */
  function journald(starts) {
    /** @type {{ line: string, id: string, system?: object }[]} */
    const entries = [];
    let id = "";
    let count = 0;
    let isRunning = false;
    let before = () => {};
    const said = (/** @type {string} */ line, /** @type {string} */ message, /** @type {object} */ more = {}) => entries.push({ line, id, system: { MESSAGE_ID: message, INVOCATION_ID: id, ...more } });
    const failed = (/** @type {string} */ result) => said(`app@toko.service: Failed with result '${result}'.`, "d9b373ed55a64feb8242e02dbe79a49c", { UNIT_RESULT: result });
    const stop = () => {
      if (!isRunning) return;
      said("Stopping app@toko.service...", "de5b426a63be47a7b6ac3eaac82e2f6f");
      entries.push({ line: "Error: Cannot find module 'versi-lama'", id });
      said("app@toko.service: Main process exited, code=exited, status=143/n/a", "98e322203f7a4ed290d09fe03c09fe15", { EXIT_CODE: "exited", EXIT_STATUS: "143" });
      failed("exit-code");
      said("Stopped app@toko.service.", "9d1aaa27d60140bd96365438aad20286");
      isRunning = false;
    };
    const go = (/** @type {Run[]} */ runs) => {
      for (const { app: lines, ends } of runs) {
        id = String(++count).padStart(32, "0");
        said("Started app@toko.service.", "39f53479d3a045ac8e11786248231fbf");
        entries.push(...lines.map((line) => ({ line, id })));
        isRunning = ends === undefined;
        if (ends === undefined) continue;
        if (ends === "success") {
          said("app@toko.service: Deactivated successfully.", "7ad2d189f7e94e70a38c781354912448");
          continue;
        }
        failed(ends);
        said("app@toko.service: Scheduled restart job, restart counter is at 1.", "5eb03494b6584870a536b337290809b3");
      }
    };
    /** @param {string} cmd @param {string[]} args */
    const runHook = (cmd, args) => {
      const ok = (/** @type {string[]} */ lines) => ({ status: 0, stdout: lines.map((line) => `${line}\n`).join(""), stderr: "" });
      if (cmd === "systemctl" && args.join(" ") === "restart app@toko.service") {
        before();
        before = () => {};
        stop();
        go(starts.shift() ?? [{ app: ["versi lama berjalan"] }]);
      }
      if (cmd === "systemctl" && args[0] === "disable" && args.includes("app@toko.service")) stop();
      const at = args.indexOf("journalctl");
      if (cmd !== "journalctl" && at === -1) return undefined;
      const options = args.slice(at + 1);
      if (options.includes("--show-cursor")) return ok(["-- No entries --", `-- cursor: c${entries.length}`]);
      const cursor = /^--after-cursor=c(\d+)$/.exec(options.find((option) => option.startsWith("--after")) ?? "")?.[1];
      const place = Number(cursor ?? 0);
      const run = /^_SYSTEMD_INVOCATION_ID=(\w+) \+ _PID=1 INVOCATION_ID=\1 /.exec(options.join(" "))?.[1];
      const found = entries.slice(place).filter((entry) => run === undefined || entry.id === run);
      if (options.includes("json")) {
        assert.ok(options.includes("_PID=1") && options.includes("UNIT=app@toko.service"));
        return ok(found.flatMap((entry) => (entry.system ? [JSON.stringify({ __CURSOR: `c${entries.indexOf(entry) + 1}`, ...entry.system })] : [])));
      }
      // As the real one: after a cursor these are the first lines, otherwise the last.
      const most = Number(options[options.indexOf("-n") + 1]);
      return ok((cursor === undefined ? found.slice(-most) : found.slice(0, most)).map(({ line }) => line));
    };
    return {
      runHook,
      /** Do this just before the next restart by Shiplite. @param {() => void} act */
      beforeRestart: (act) => (before = act),
      /** Somebody stops the app, which ends without an error. */
      halt: () => {
        if (!isRunning) return;
        said("Stopping app@toko.service...", "de5b426a63be47a7b6ac3eaac82e2f6f");
        said("app@toko.service: Deactivated successfully.", "7ad2d189f7e94e70a38c781354912448");
        said("Stopped app@toko.service.", "9d1aaa27d60140bd96365438aad20286");
        isRunning = false;
      },
      /** The app that runs fails now, and systemd starts it again. @param {Run[]} runs */
      crash: (...runs) => {
        failed("exit-code");
        said("app@toko.service: Scheduled restart job, restart counter is at 1.", "5eb03494b6584870a536b337290809b3");
        go(runs);
      },
    };
  }

  it("out of memory while it started: known from what systemd wrote, also when systemd has started it again since", async () => {
    await register("toko");
    const words = "app@toko.service: Failed with result 'oom-kill'.";
    const runs = { killed: { app: ["mulai", words], ends: "oom-kill" }, crashes: { app: ["mulai", words], ends: "exit-code" }, goesOn: { app: ["mulai lagi"] } };
    for (const [starts, sha, rule] of /** @type {[Run[], string, string | null][]} */ ([
      [[runs.killed, runs.goesOn], SHA1, "start-out-of-memory"],
      [[runs.crashes, runs.goesOn], SHA2, null],
      [[runs.killed, runs.crashes, runs.goesOn], "c".repeat(40), "start-out-of-memory"],
    ])) {
      const log = journald([starts]);
      // The next start is under way, and has no result yet.
      const answer = { status: 0, stdout: "Result=success\nExecMainStatus=0\nControlGroup=\n", stderr: "" };
      const fake = fakeSystem({ restarts: () => 1, runHook: (cmd, args) => (args.includes("Result,ExecMainStatus,ControlGroup") ? answer : log.runHook(cmd, args)) });
      await assert.rejects(run("toko", sha, nodeManifest("toko"), fake), /crash saat start/);
      assert.equal(entries().at(-1)?.sha, sha);
      assert.equal(entries().at(-1)?.rule, rule, "the app can write the same words");
    }
  });

  it("the second failed first deployment gets its own cause, and no line of the one before", async () => {
    await register("toko");
    const log = journald([[{ app: ["Error: Cannot find module 'expresso'"] }], [{ app: ["Error: Konfigurasi tidak valid: harga"] }]]);
    const failing = () => fakeSystem({ restarts: () => 1, runHook: log.runHook });
    await assert.rejects(run("toko", SHA1, nodeManifest("toko"), failing()), /crash saat start/);
    const second = failing();
    await assert.rejects(run("toko", SHA2, nodeManifest("toko"), second), /crash saat start/);
    assert.deepEqual(entries().map(({ rule, sha, count }) => [rule, sha, count]), [["start-module-missing", SHA1, 1], [null, SHA2, 1]]);
    const evidence = entries()[1]?.evidence.join("\n") ?? "";
    assert.match(evidence, /Konfigurasi tidak valid: harga/);
    assert.doesNotMatch(evidence, /expresso|versi-lama/);
    assert.ok(second.logs.some((line) => line.includes("expresso")), "the log for GitHub is as it was");
  });

  it("what the version before wrote while it stopped, and the code with which it ended, are not of this start", async () => {
    await register("toko");
    const log = journald([[{ app: ["versi satu"] }], [{ app: ["Error: harga aneh"] }]]);
    await run("toko", SHA1, nodeManifest("toko"), fakeSystem({ runHook: log.runHook }));
    let isFailing = true;
    /** @type {unknown} */
    let seen = null;
    // A rule that never applies sees the facts.
    RULES.push({ ...(RULES[0] ?? assert.fail()), id: "spy", source: "server", needs: (facts) => ((seen = facts), false) });
    try {
      await assert.rejects(run("toko", SHA2, nodeManifest("toko"), fakeSystem({ restarts: () => (isFailing ? 1 : 0), runHook: log.runHook })), /crash saat start/);
    } finally {
      isFailing = false;
      RULES.pop();
    }
    const { port, exitCode, oom } = /** @type {any} */ (seen);
    assert.deepEqual({ port, exitCode, oom }, { port: 4300, exitCode: null, oom: false });
    assert.equal(entries()[0]?.rule, null);
    assert.match(entries()[0]?.evidence.join("\n") ?? "", /harga aneh/);
    assert.doesNotMatch(entries()[0]?.evidence.join("\n") ?? "", /versi-lama|versi satu/);
  });

  it("an app that writes 1000 lines before it stops: its last lines are read, not those of the start that systemd made after it", async () => {
    await register("toko");
    const info = Array.from({ length: 1000 }, (_, i) => `info baris ${i}`);
    const log = journald([[{ app: [...info, "Error: Cannot find module 'expresso'"], ends: "exit-code" }, { app: info }]]);
    await assert.rejects(run("toko", SHA1, nodeManifest("toko"), fakeSystem({ restarts: () => 1, runHook: log.runHook })), /crash saat start/);
    assert.equal(entries()[0]?.rule, "start-module-missing");
    assert.deepEqual(entries()[0]?.values.module, "expresso");
  });

  it("an app that goes on without an answer: the last of its many lines are read", async () => {
    await register("toko");
    const log = journald([[{ app: [...Array.from({ length: 1000 }, (_, i) => `info baris ${i}`), "Error: harga aneh"] }]]);
    await assert.rejects(run("toko", SHA1, nodeManifest("toko"), fakeSystem({ restarts: () => 1, runHook: log.runHook })), /crash saat start/);
    assert.match(entries()[0]?.evidence.join("\n") ?? "", /harga aneh/);
  });

  it("the old version that systemd starts again just before the new one gives no line and no fact", async () => {
    await register("toko");
    const log = journald([[{ app: ["versi satu"] }], [{ app: ["Error: harga aneh"], ends: "exit-code" }]]);
    await run("toko", SHA1, nodeManifest("toko"), fakeSystem({ runHook: log.runHook }));
    log.beforeRestart(() => log.crash({ app: ["Error: Cannot find module 'versi-lama'"], ends: "oom-kill" }, { app: ["Error: Cannot find module 'versi-lama'"] }));
    let isNew = true;
    await assert.rejects(run("toko", SHA2, nodeManifest("toko"), fakeSystem({ restarts: () => (isNew ? 1 : 0), runHook: log.runHook, health: () => ((isNew = false), 200) })), /crash saat start/);
    assert.equal(entries()[0]?.rule, null);
    assert.match(entries()[0]?.evidence.join("\n") ?? "", /harga aneh/);
    assert.doesNotMatch(entries()[0]?.evidence.join("\n") ?? "", /versi-lama|versi satu/);
  });

  it("the same commit sent twice, and refused while the first is under way: solved once that one runs; a later failure of it is not", async () => {
    await register("toko");
    const fake = fakeSystem();
    const again = () => errorOf(run("toko", SHA1, nodeManifest("toko"), fake));
    /** @type {Error | null} */
    let refused = null;
    const { httpStatus } = fake.sys;
    fake.sys.httpStatus = async (...args) => {
      if (refused === null) {
        refused = new Error("not yet");
        refused = await again();
        assert.ok(openFailure(env.paths, "toko"), "the first can still fail");
      }
      return httpStatus(...args);
    };
    await run("toko", SHA1, nodeManifest("toko"), fake);
    assert.match(String(refused), /deployment lain untuk aplikasi ini sedang berjalan/);
    assert.equal(entries().length, 1);
    assert.equal(openFailure(env.paths, "toko"), null);
    const free = holdLock(app().lock, "deploy");
    await again();
    free();
    assert.equal(entries().length, 2, "not one that repeats: a version worked in between");
    assert.equal(openFailure(env.paths, "toko")?.sha, SHA1);
  });

  /** What the rules get when a deployment of toko fails, and its error. @param {Parameters<typeof fakeSystem>[0]} options @param {string} [sha] */
  async function factsOf(options, sha = SHA1) {
    /** @type {any} */
    let facts = null;
    // A rule that never applies sees them.
    RULES.push({ ...(RULES[0] ?? assert.fail()), id: "spy", source: "server", needs: (given) => ((facts = given), false) });
    try {
      const fake = fakeSystem(options);
      const { sleep } = fake.sys;
      let slept = 0;
      fake.sys.sleep = (ms) => ((slept += ms), sleep(ms));
      const { message } = await errorOf(run("toko", sha, nodeManifest("toko"), fake));
      return { message, slept, facts };
    } finally {
      RULES.pop();
    }
  }
  const URL_4300 = "http://127.0.0.1:4300/api/health";

  it("an app that answers with an error is not one that does not answer: the last status is in the message and in the facts", async () => {
    await register("toko");
    /** @type {[number[], number | null, string][]} */
    const cases = [
      [[400], 400, `${URL_4300} menjawab HTTP 400, bukan 200 sampai 399`],
      [[503, 500], 500, `${URL_4300} menjawab HTTP 500, bukan 200 sampai 399`],
      [[0, 404, 404, 404, 0], 404, `${URL_4300} menjawab HTTP 404, bukan 200 sampai 399`],
      // It answered once, and hangs since then.
      [[503, 0], null, `${URL_4300} tidak menjawab dalam 5 detik`],
      [[0], null, `${URL_4300} tidak menjawab dalam 5 detik`],
      [[200, 500], 500, `${URL_4300} menjawab HTTP 500, bukan 200 sampai 399, setelah sempat sehat`],
      [[302, 0], 302, `${URL_4300} berhenti menjawab`],
    ];
    for (const [answers, status, message] of cases) {
      const left = [...answers];
      const found = await factsOf({ health: () => (left.length > 1 ? left.shift() : left[0]) ?? 0 });
      assert.deepEqual([found.message, found.facts.healthStatus, found.facts.ended], [message, status, false], String(answers));
      assert.equal(history().at(-1)?.error, message);
    }
  });

  it("a program that ends without an error is not waited for, and the facts say so; one that somebody stopped did not end by itself", async () => {
    await register("toko");
    const ended = { app: ["selesai"], ends: "success" };
    const log = journald([[ended]]);
    const found = await factsOf({ health: () => 0, activeState: () => "inactive", runHook: log.runHook });
    assert.equal(found.message, "app@toko.service berhenti tanpa kesalahan sebelum sehat");
    assert.deepEqual([found.facts.ended, found.facts.healthStatus, found.facts.exitCode], [true, null, null]);
    assert.ok(found.slept <= 2_000, `${found.slept} ms`);

    const other = journald([[{ app: ["berjalan"] }]]);
    const stopped = await factsOf({ health: () => 0, activeState: () => (other.halt(), "inactive"), runHook: other.runHook }, SHA2);
    assert.equal(stopped.message, "app@toko.service berhenti tanpa kesalahan sebelum sehat");
    assert.equal(stopped.facts.ended, false);

    // After it was healthy.
    let checks = 0;
    const later = await factsOf({ activeState: () => (checks++ < 1 ? "active" : "inactive"), runHook: journald([[ended]]).runHook }, SHA2);
    assert.deepEqual([later.message, later.facts.ended, later.facts.healthStatus], ["app@toko.service berhenti setelah sempat sehat", true, 200]);
  });

  it("a service that is inactive for a moment, between a stop and a start by somebody else, is waited for", async () => {
    await register("toko");
    let checks = 0;
    await run("toko", SHA1, nodeManifest("toko"), fakeSystem({ health: () => (checks < 3 ? 0 : 200), activeState: () => (++checks === 1 ? "inactive" : "active") }));
    assert.equal(history().at(-1)?.result, "ok");
  });

  it("a restart and a rollback say the same about the health check", async () => {
    await register("toko");
    for (const sha of [SHA1, SHA2]) await run("toko", sha, nodeManifest("toko"), fakeSystem());
    const given = (/** @type {Parameters<typeof fakeSystem>[0]} */ options) => ({ paths: env.paths, sys: fakeSystem(options).sys, name: "toko", healthTimeoutMs: 5_000, stableMs: 0 });
    /** @type {[Parameters<typeof fakeSystem>[0], string][]} */
    const cases = [
      [{ health: () => 500 }, `${URL_4300} menjawab HTTP 500, bukan 200 sampai 399`],
      [{ health: () => 0 }, `${URL_4300} tidak menjawab dalam 5 detik`],
      [{ health: () => 0, activeState: () => "inactive" }, "app@toko.service berhenti tanpa kesalahan sebelum sehat"],
    ];
    for (const [options, message] of cases) {
      assert.equal((await errorOf(restartApp(given(options)))).message, message);
      assert.equal((await errorOf(rollback(given(options)))).message, message);
    }
    assert.equal(readState(app(), "toko").current?.sha, SHA2);
    assert.equal(fs.existsSync(app().failures), false);
  });

  it("the last 400 lines of the log are kept for the record", () => {
    const fake = fakeSystem();
    const { sys, kept } = keepLog(fake.sys);
    for (let i = 0; i < 300; i++) sys.log(`baris ${i}`);
    sys.log(Array.from({ length: 200 }, (_, i) => `baris ${300 + i}`).join("\n"));
    assert.deepEqual(kept.lines, Array.from({ length: 400 }, (_, i) => `baris ${100 + i}`));
    assert.equal(fake.logs.length, 301);
  });

  it("an error after the version runs is no failed deployment", async () => {
    await register("toko");
    const fake = fakeSystem();
    const { log } = fake.sys;
    fake.sys.log = (message) => {
      if (message.includes("aktif ✅")) throw new Error("EPIPE");
      log(message);
    };
    await assert.rejects(run("toko", SHA1, nodeManifest("toko"), fake), /EPIPE/);
    assert.deepEqual(history().map(({ result }) => result), ["ok"]);
    assert.equal(fs.existsSync(app().failures), false);
  });

  it("a secret in the message of the error is hidden in both files; when the secrets are not known the history stays as it was", async () => {
    await register("toko", "APP_SECRET=nilai-penanda-1\n");
    const manifest = nodeManifest("toko", { start: ["node", "dist/nilai-penanda-1.js"] });
    const refuse = () => errorOf(run("toko", SHA1, manifest, fakeSystem()));
    assert.match((await refuse()).message, /nilai-penanda-1/);
    assert.equal(entries()[0]?.rule, "entry-file-missing");
    for (const file of [app().state, app().failures]) {
      assert.ok(fs.readFileSync(file, "utf8").includes("<rahasia>"), file);
      assert.ok(!fs.readFileSync(file, "utf8").includes("nilai-penanda"), file);
    }
    fs.rmSync(app().env);
    fs.mkdirSync(app().env);
    const error = await refuse();
    assert.equal(history().at(-1)?.error, error.message.slice(0, 300));
    assert.ok(!fs.readFileSync(app().failures, "utf8").includes("nilai-penanda"));
  });

  it("a message with commands for a terminal is stored without them, also when the secrets cannot be hidden", async () => {
    const evil = "\x1b]0;judul palsu\x07\x1b[2J\x9b2J\u202e";
    const manifest = { ...PAGE, headers: { [`X ${evil}baik`]: "1" } };
    /** @type {[string, () => void][]} */
    const cases = [
      ["hidden", () => fs.writeFileSync(app().env, "A=nilai-penanda-1\n")],
      ["too many secrets", () => fs.writeFileSync(app().env, Array.from({ length: 12_000 }, (_, i) => `V${i}=nilai-yang-panjang-sekali-${i}-${"x".repeat(20)}\n`).join(""))],
      ["not known", () => (fs.rmSync(app().env), fs.mkdirSync(app().env))],
    ];
    await register("toko");
    for (const [what, prepare] of cases) {
      prepare();
      await errorOf(run("toko", SHA1, manifest, fakeSystem(), { "index.html": "x" }));
      const { error = "" } = history().at(-1) ?? {};
      assert.match(error, /baik/, what);
      assert.doesNotMatch(error, /(?!\n)[\p{Cc}\p{Cf}]/u, what);
      assert.doesNotMatch(JSON.stringify(entries()), /\\u001b|[\x7f-\x9f\u202e]/, what);
    }
    // 300 characters, and no half one at the end.
    const long = { ...PAGE, headers: { [`X ${"😀".repeat(400)}`]: "1" } };
    for (const pad of ["", "x"]) {
      await errorOf(run("toko", SHA2, { ...long, headers: { [`X ${pad}${"😀".repeat(400)}`]: "1" } }, fakeSystem(), { "index.html": "x" }));
      assert.ok((history().at(-1)?.error ?? "\ud83d").isWellFormed());
    }
  });

  it("many refused versions do not push the running one and the one before it out of the history", async () => {
    await register("toko");
    const later = fakeSystem();
    for (const sha of [SHA1, SHA2]) await run("toko", sha, nodeManifest("toko"), later);
    for (let i = 0; i < 25; i++) await assert.rejects(run("toko", "c".repeat(40), nodeManifest("toko", { required_env: ["A_KEY"] }), later), /env belum diisi/);
    assert.equal(history().length, 20);
    assert.deepEqual(history().slice(0, 3).map(({ result, sha }) => [result, sha]), [["ok", SHA1], ["ok", SHA2], ["failed", "c".repeat(40)]]);
    assert.deepEqual([readState(app(), "toko").previous?.sha, readState(app(), "toko").current?.sha], [SHA1, SHA2]);
  });

  describe("a package that does not arrive", () => {
    const archive = () => path.join(app().dir, ".incoming-1.tgz");
    const receive = (/** @type {Readable} */ source, /** @type {object} */ more = {}) => receivePackage({ paths: env.paths, sys: fakeSystem().sys, name: "toko", sha: SHA1, archive: archive(), source, ...more });
    const broken = async function* () {
      yield Buffer.from("awal");
      throw new Error("sambungan terputus");
    };
    /** @type {[string, RegExp, string | null, () => Promise<void>][]} */
    const cases = [
      ["too large", /^paket lebih dari 1 GB$/, "package-too-large", () => receive(Readable.from([Buffer.alloc(6), Buffer.alloc(6)]), { maxBytes: 10 })],
      ["the disk is full", /^ENOSPC: no space left on device/, "disk-full", () => {
        fs.symlinkSync("/dev/full", archive());
        return receive(Readable.from([Buffer.alloc(100)]));
      }],
      ["the connection breaks", /^sambungan terputus$/, null, () => receive(Readable.from(broken()))],
    ];
    it("a package that is too large is refused in one sentence, without a stack trace in the log of GitHub", async () => {
      await assert.rejects(cases[0][3](), DeployError);
    });
    for (const [what, message, rule, go] of cases) {
      it(`${what}: recorded, the package is removed first, and the history is left to who has the lock`, async () => {
        await register("toko");
        const free = holdLock(app().lock, "restore");
        const files = fs.readdirSync(app().dir);
        const error = await errorOf(go());
        free();
        assert.match(error.message, message);
        assert.deepEqual(entries().map((entry) => [entry.sha, entry.rule, entry.evidence]), [[SHA1, rule, [error.message]]]);
        assert.deepEqual(fs.readdirSync(app().dir).filter((file) => !files.includes(file)), ["failures.json"]);
      });
    }

    it("one that arrives is written with mode 600; for an app that is gone nothing stays", async () => {
      await register("toko");
      await receive(Readable.from([Buffer.from("isi")]));
      assert.equal(fs.readFileSync(archive(), "utf8"), "isi");
      assert.equal(fs.statSync(archive()).mode & 0o777, 0o600);
      fs.rmSync(archive());
      assert.equal(fs.existsSync(app().failures), false);
      fs.rmSync(app().registration);
      await assert.rejects(receive(Readable.from(broken())), /terputus/);
      assert.deepEqual(fs.readdirSync(app().dir).filter((file) => /failures|incoming/.test(file)), []);
      fs.rmSync(app().dir, { recursive: true });
      await assert.rejects(receive(Readable.from([Buffer.from("isi")])), /ENOENT/);
      assert.equal(fs.existsSync(app().dir), false);
    });

    it("in a space that is frozen it leaves no record, like every refusal there", async () => {
      const c = { paths: env.paths, sys: fakeSystem().sys };
      const { id } = await createSpace(c, { name: "Budi", limits: null });
      createAppAccount(c, "toko", { space: id });
      await updateSpace(c, id, { frozen: true });
      await assert.rejects(receive(Readable.from(broken())), /terputus/);
      assert.equal(fs.existsSync(app().failures), false);
    });
  });

  it("a deployment that worked, or an app that is not registered, leaves no record", async () => {
    await register("toko");
    await run("toko", SHA1, nodeManifest("toko"), fakeSystem());
    assert.equal(fs.existsSync(app().failures), false);
    await assert.rejects(run("lain", SHA1, nodeManifest("lain"), fakeSystem()), /belum terdaftar/);
    await assert.rejects(run("toko", "bukan-sha", nodeManifest("toko"), fakeSystem()), /sha tidak valid/);
    assert.equal(fs.existsSync(appPaths(env.paths, "lain").dir), false);
    assert.equal(fs.existsSync(app().failures), false);
  });
});
