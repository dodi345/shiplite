// @ts-check
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { main } from "../lib/cli.js";
import { DeployError, deploy, KEEP_RELEASES, releaseName, restartApp, rollback } from "../lib/deploy.js";
import { writeDnsConfig } from "../lib/dns.js";
import { appPaths, createAppAccount, readActiveManifest, readState } from "../lib/registry.js";
import { createSpace, updateSpace } from "../lib/spaces.js";
import { realRun } from "../lib/system.js";
import {
  createTestEnv,
  fakeCloudflare,
  BINARY_FILES,
  binaryManifest,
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

  it("health check gagal → kembali ke release sebelumnya, release gagal dihapus", async () => {
    await register("words");
    await run("words", SHA1, nodeManifest("words"), fakeSystem());
    const app = appPaths(env.paths, "words");
    const good = fs.readlinkSync(app.current);
    const goodSite = fs.readFileSync(app.site, "utf8");

    const fake = fakeSystem({ health: () => 502 });
    await assert.rejects(
      run("words", SHA2, nodeManifest("words", { domains: ["baru.example.com"] }), fake),
      /tidak menjawab dalam 5 detik/,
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
      [nodeManifest("lain"), NODE_FILES, /app "words"/],
      [nodeManifest("words", { required_env: ["LLM_API_KEY"] }), NODE_FILES, /env belum diisi: LLM_API_KEY/],
      [nodeManifest("words"), NODE_FILES, /server belum punya Node 24\. Jalankan: sudo shiplite runtime add node 24/, { nodeVersion: "v22.1.0" }],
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
      await assert.rejects(run("words", SHA1, nodeManifest("words", { start }), fakeSystem()), /start tidak punya file skrip/, start.join(" "));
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
      ["deploy", "deploy lain untuk app ini sedang berjalan; coba lagi nanti"],
      ["rollback", "app sedang di-deploy; coba lagi nanti"],
    ])) {
      const free = holdLock(app.lock, kind);
      const refused = sleeping();
      await assert.rejects(run("words", SHA2, nodeManifest("words"), refused.fake), (e) => e instanceof DeployError && e.message === message);
      assert.equal(refused.slept.count, 0, `${kind}: langsung ditolak`);
      free();
    }

    const stuck = holdLock(app.lock, "restore");
    const late = sleeping();
    await assert.rejects(run("words", SHA2, nodeManifest("words"), late.fake), (e) => e instanceof DeployError && e.message === "app sedang dikerjakan (restore); coba lagi nanti");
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
    const busy = (/** @type {unknown} */ e) => e instanceof DeployError && e.message === "app sedang di-deploy; coba lagi nanti";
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
  it("mode root: config FrankenPHP di release, ExecStart frankenphp run", async () => {
    await register("toko");
    const fake = fakeSystem();
    await run("toko", SHA1, phpManifest("toko"), fake, PHP_FILES);
    const app = appPaths(env.paths, "toko");
    const config = path.join(app.current, ".shiplite", "frankenphp.caddy");
    assert.ok(fs.existsSync(config));
    assert.ok(fs.statSync(config).mode & 0o004);
    const dropIn = fs.readFileSync(app.dropIn, "utf8");
    assert.ok(dropIn.includes(`ExecStart=${env.paths.runtimes}/php/8.4/frankenphp run --config ${app.current}/.shiplite/frankenphp.caddy`));
    assert.ok(dropIn.includes(`Environment=PHP_BINARY=${env.paths.runtimes}/php/8.4/php\n`), dropIn);
    assert.ok(fake.calls.includes("systemctl restart app@toko.service"));
    // Versi PHP dicek lewat pembungkus php yang juga dipakai ExecStart/PHP_BINARY.
    assert.ok(fake.calls.includes(`${env.paths.runtimes}/php/8.4/php -r echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;`), fake.calls.join("\n"));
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
    await assert.rejects(run("toko", SHA1, phpManifest("toko"), fake, PHP_FILES), /server belum punya PHP 8\.4\. Jalankan: sudo shiplite runtime add php 8\.4/);
    assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")));
  });

  it("pembungkus php tidak ada/tidak jalan (walau frankenphp ada) → deploy ditolak dengan perintah runtime add", async () => {
    await register("toko");
    const fake = fakeSystem({
      runHook: (cmd) => (cmd.endsWith("/php/8.4/php") ? { status: 127, stdout: "", stderr: `${cmd}: not found` } : undefined),
    });
    await assert.rejects(run("toko", SHA1, phpManifest("toko"), fake, PHP_FILES), /server belum punya PHP 8\.4\. Jalankan: sudo shiplite runtime add php 8\.4/);
    assert.ok(!fake.calls.some((c) => c.startsWith("systemctl restart")));
  });

  it("versi PHP beda ditolak", async () => {
    await register("toko");
    await assert.rejects(run("toko", SHA1, phpManifest("toko"), fakeSystem({ phpVersion: "8.3" }), PHP_FILES), /server belum punya PHP 8\.4/);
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
      /file start "api" tidak bisa dijalankan user app-api \(izin 644\): release milik root, .*; tambahkan "chmod 755 api" di build/,
    );
  });

  it("file program tidak ada di paket ditolak", async () => {
    await register("api");
    const archive = makeArchive(env.root, manifest(), { other: "x" });
    await assert.rejects(
      deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha: SHA1, archive, stableMs: 0 }),
      /file start "api" tidak bisa dijalankan \(bukan file executable di paket\)/,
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
      /^DeployError: file start "api" tidak bisa dijalankan user app-api \(izin 700\): release milik root, jadi file harus bisa dijalankan semua user; tambahkan "chmod 755 api" di build$/,
    );
  });

  it("skrip #! 711 ditolak (harus bisa dibaca); program biasa 711 dan skrip 755 lolos", async () => {
    await register("api");
    await assert.rejects(
      deployApi(makeArchive(env.root, manifest(), BINARY_FILES, {}, { api: 0o711 })),
      /^DeployError: file start "api" tidak bisa dijalankan user app-api \(izin 711\): release milik root, jadi skrip #! harus bisa dibaca dan dijalankan semua user; tambahkan "chmod 755 api" di build$/,
    );
    await deployApi(makeArchive(env.root, manifest(), ELF, {}, { api: 0o711 }));
    await deployApi(makeArchive(env.root, manifest(), BINARY_FILES, {}, { api: 0o755 }), SHA2);
  });

  it("worker dan release memakai aturan yang sama", async () => {
    await register("api");
    const withWorker = binaryManifest("api", { workers: { jobs: { start: ["./jobs"] } } });
    await assert.rejects(
      deployApi(makeArchive(env.root, withWorker, { ...BINARY_FILES, jobs: "#!/bin/sh\n" }, {}, { api: 0o755, jobs: 0o750 })),
      /file workers\.jobs "jobs" tidak bisa dijalankan user app-api \(izin 750\)/,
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
    assert.ok(!fake.calls.some((c) => c.includes("--version") || c.includes("php-cli")));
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
      /server belum punya Python 3\.12\. Jalankan: sudo shiplite runtime add python 3\.12/,
    );
    const missing = fakeSystem({ pythonVersion: null });
    await assert.rejects(
      run("tools", SHA1, pythonManifest("tools"), missing, PYTHON_FILES),
      /server belum punya Python 3\.12\. Jalankan: sudo shiplite runtime add python 3\.12/,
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
    assert.ok(dropIn.includes(`ExecStart=${env.paths.runtimes}/php/8.4/php artisan queue:work --max-time=3600\n`), dropIn);
    assert.ok(dropIn.includes(`Environment=PHP_BINARY=${env.paths.runtimes}/php/8.4/php\n`), dropIn);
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
    const fake = fakeSystem({ restarts: (u) => (u.startsWith("app-worker@") ? 1 : 0) });
    await assert.rejects(
      run("toko", SHA2, phpManifest("toko", { workers: { queue: { start: ["php", "artisan", "queue:work"], memory: "200M" } } }), fake, PHP_FILES),
      /worker queue berhenti setelah start \(sudo shiplite logs toko --worker queue\)/,
    );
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
    assert.ok(call.includes(` --setenv=PHP_BINARY=${env.paths.runtimes}/php/8.4/php `), call);
    assert.ok(call.endsWith(` -- ${env.paths.runtimes}/php/8.4/php artisan migrate --force`), call);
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
      /perintah release gagal \(kode 1\); versi lama tetap jalan/,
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
      /file release "migrate" tidak bisa dijalankan/,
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
