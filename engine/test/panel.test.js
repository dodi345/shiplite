// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { main } from "../lib/cli.js";
import { readActiveManifest, appPaths, readState } from "../lib/registry.js";
import { createTestEnv, fakeSystem } from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
const COMMIT = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0";
const COMMIT2 = "b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1";
const TEMPLATE = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../panel/deploy.template.json"), "utf8"));
const PANEL_ENV = "PANEL_ORIGIN=https://panel.example.com\nCF_ACCESS_TEAM_DOMAIN=tim.cloudflareaccess.com\nCF_ACCESS_AUD=abc\n";

beforeEach(() => {
  env = createTestEnv();
  clock = fakeSystem();
});
afterEach(() => env.cleanup());

/** Bundle palsu di paths.panelBundle + COMMIT. */
function installBundle(commit = COMMIT) {
  const bundle = env.paths.panelBundle;
  fs.mkdirSync(path.join(bundle, "dist"), { recursive: true });
  fs.mkdirSync(path.join(bundle, "node_modules", "hono"), { recursive: true });
  fs.writeFileSync(path.join(bundle, "dist", "index.js"), "// panel\n");
  fs.writeFileSync(path.join(bundle, "node_modules", "hono", "package.json"), "{}\n");
  fs.writeFileSync(path.join(bundle, "package.json"), "{}\n");
  fs.writeFileSync(path.join(bundle, "deploy.template.json"), JSON.stringify(TEMPLATE));
  fs.writeFileSync(env.paths.commitFile, `${commit}\n`);
}

/** @param {boolean} [withEnv] */
async function registerPanel(withEnv = true) {
  const { sys } = fakeSystem();
  assert.equal(await main(["register", "panel"], { paths: env.paths, sys }), 0);
  if (withEnv) fs.writeFileSync(appPaths(env.paths, "panel").env, PANEL_ENV);
}

// Satu jam palsu per test: deploy berurutan tidak jatuh di detik yang sama (nama release memuat cap waktu).
/** @type {ReturnType<typeof fakeSystem>} */
let clock;

/** @param {string[]} args */
async function panelDeploy(args) {
  const fake = fakeSystem();
  fake.sys.now = clock.sys.now;
  const code = await main(["panel-deploy", ...args], { paths: env.paths, sys: fake.sys });
  return { code, out: fake.logs.join("\n"), fake };
}

const storedDomain = () => JSON.parse(fs.readFileSync(env.paths.panelConfig, "utf8")).domain;

describe("sudo shiplite panel-deploy", () => {
  it("pertama kali tanpa --domain: ditolak dengan petunjuk", async () => {
    installBundle();
    await registerPanel();
    const r = await panelDeploy([]);
    assert.equal(r.code, 1);
    assert.match(r.out, /sudo shiplite panel-deploy --domain <domain-panel>/);
    assert.equal(fs.existsSync(env.paths.panelConfig), false);
    assert.equal(readState(appPaths(env.paths, "panel"), "panel").current, null);
  });

  it("--domain: ter-deploy dari bundle; release berisi deploy.json dengan domains [domain], sha = COMMIT; domain tersimpan (600)", async () => {
    installBundle();
    await registerPanel();
    const r = await panelDeploy(["--domain", "panel.example.com"]);
    assert.equal(r.code, 0, r.out);
    const app = appPaths(env.paths, "panel");
    const state = readState(app, "panel");
    assert.equal(state.current?.sha, COMMIT);
    const manifest = readActiveManifest(env.paths, "panel");
    assert.deepEqual(manifest?.domains, ["panel.example.com"]);
    assert.equal(manifest?.type, "node");
    const release = path.join(app.releases, state.current?.release ?? "");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(release, "deploy.json"), "utf8")), { ...TEMPLATE, domains: ["panel.example.com"] });
    assert.ok(fs.existsSync(path.join(release, "dist", "index.js")));
    assert.ok(fs.existsSync(path.join(release, "node_modules", "hono", "package.json")));
    assert.ok(!fs.existsSync(path.join(release, "deploy.template.json")));
    assert.equal(storedDomain(), "panel.example.com");
    assert.equal(fs.statSync(env.paths.panelConfig).mode & 0o777, 0o600);
    // Berkas sementara di apps/panel/ dibersihkan.
    assert.deepEqual(fs.readdirSync(app.dir).filter((f) => f.startsWith(".panel-deploy")), []);
  });

  it("kedua kali tanpa --domain: memakai domain tersimpan; --domain baru menggantinya", async () => {
    installBundle();
    await registerPanel();
    assert.equal((await panelDeploy(["--domain", "panel.example.com"])).code, 0);
    const again = await panelDeploy([]);
    assert.equal(again.code, 0, again.out);
    assert.deepEqual(readActiveManifest(env.paths, "panel")?.domains, ["panel.example.com"]);
    const moved = await panelDeploy(["--domain", "baru.example.com"]);
    assert.equal(moved.code, 0, moved.out);
    assert.deepEqual(readActiveManifest(env.paths, "panel")?.domains, ["baru.example.com"]);
    assert.equal(storedDomain(), "baru.example.com");
  });

  it("COMMIT sama dengan release aktif (install ulang): deploy kedua berhasil dan panel tetap aktif", async () => {
    installBundle();
    await registerPanel();
    assert.equal((await panelDeploy(["--domain", "panel.example.com"])).code, 0);
    const second = await panelDeploy([]);
    assert.equal(second.code, 0, second.out);
    const state = readState(appPaths(env.paths, "panel"), "panel");
    assert.equal(state.current?.sha, COMMIT);
    assert.equal(state.previous?.sha, COMMIT);
    assert.notEqual(state.current?.release, state.previous?.release);
    assert.equal(state.history.filter((h) => h.result === "ok").length, 2);
    // COMMIT baru juga jalan.
    installBundle(COMMIT2);
    assert.equal((await panelDeploy([])).code, 0);
    assert.equal(readState(appPaths(env.paths, "panel"), "panel").current?.sha, COMMIT2);
  });

  it("app panel belum terdaftar: ditolak dengan petunjuk register + agent-access; tidak membuat apa pun", async () => {
    installBundle();
    const r = await panelDeploy(["--domain", "panel.example.com"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /sudo shiplite register panel/);
    assert.match(r.out, /sudo shiplite agent-access panel/);
    assert.equal(fs.existsSync(env.paths.panelConfig), false);
    assert.equal(fs.existsSync(appPaths(env.paths, "panel").dir), false);
  });

  it("domain tidak valid ditolak", async () => {
    installBundle();
    await registerPanel();
    for (const bad of ["bukan domain", "Panel.Example.com", "panel", "a/b.example.com", ""]) {
      const r = await panelDeploy(["--domain", bad]);
      assert.equal(r.code, 1, bad);
      assert.match(r.out, /domain/i, bad);
    }
    assert.equal((await panelDeploy(["--domain"])).code, 1);
    assert.equal(fs.existsSync(env.paths.panelConfig), false);
  });

  it("bundle atau COMMIT tidak ada ditolak dengan pesan jelas", async () => {
    await registerPanel();
    const none = await panelDeploy(["--domain", "panel.example.com"]);
    assert.equal(none.code, 1);
    assert.match(none.out, /paket panel tidak ditemukan/);

    installBundle();
    fs.rmSync(env.paths.commitFile);
    const noCommit = await panelDeploy(["--domain", "panel.example.com"]);
    assert.equal(noCommit.code, 1);
    assert.match(noCommit.out, /COMMIT/);

    installBundle("bukan-sha");
    const badCommit = await panelDeploy(["--domain", "panel.example.com"]);
    assert.equal(badCommit.code, 1);
    assert.match(badCommit.out, /COMMIT/);

    installBundle();
    fs.rmSync(path.join(env.paths.panelBundle, "node_modules"), { recursive: true });
    const partial = await panelDeploy(["--domain", "panel.example.com"]);
    assert.equal(partial.code, 1);
    assert.match(partial.out, /node_modules/);
    assert.equal(fs.existsSync(env.paths.panelConfig), false);
  });

  it("env panel kosong: deploy ditolak (pesan required_env diteruskan), domain tidak disimpan, berkas sementara bersih", async () => {
    installBundle();
    await registerPanel(false);
    const r = await panelDeploy(["--domain", "panel.example.com"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /PANEL_ORIGIN/);
    assert.equal(fs.existsSync(env.paths.panelConfig), false);
    const app = appPaths(env.paths, "panel");
    assert.deepEqual(fs.readdirSync(app.dir).filter((f) => f.startsWith(".panel-deploy")), []);
  });

  it("bantuan menyebut panel-deploy", async () => {
    const fake = fakeSystem();
    await main(["help"], { paths: env.paths, sys: fake.sys });
    assert.match(fake.logs.join("\n"), /panel-deploy \[--domain <domain>\]/);
  });
});
