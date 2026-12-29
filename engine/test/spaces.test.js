// @ts-check
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { registerApp, removeApp } from "../lib/app-admin.js";
import { deploy } from "../lib/deploy.js";
import { DeployError } from "../lib/errors.js";
import { appPaths, createAppAccount, isRegistered, readState, writeAppOrigin, writeSetupRecord } from "../lib/registry.js";
import { createSpace, inSpace, MAIN_SPACE, PANEL_SPACE, readSpaces, spaceOf, spacePaths, updateSpace } from "../lib/spaces.js";
import { createTestEnv, fakeSystem, holdLock, makeArchive, NODE_FILES, nodeManifest } from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => {
  mock.restoreAll();
  env.cleanup();
});

/** @param {import("./helpers.js").FakeOptions} [options] */
const context = (options) => ({ paths: env.paths, sys: fakeSystem(options).sys });
/** @param {string} text */
const putSpaces = (text) => {
  fs.mkdirSync(path.dirname(env.paths.spaces), { recursive: true });
  fs.writeFileSync(env.paths.spaces, text);
};
const stored = () => JSON.parse(fs.readFileSync(env.paths.spaces, "utf8"));
/** @param {string} name */
const registration = (name) => JSON.parse(fs.readFileSync(appPaths(env.paths, name).registration, "utf8"));
/** @param {string} name @param {Record<string, unknown>} patch */
const patchRegistration = (name, patch) =>
  fs.writeFileSync(appPaths(env.paths, name).registration, JSON.stringify({ ...registration(name), ...patch }));
/** Every file and folder below the test root. */
const tree = () => fs.readdirSync(env.root, { recursive: true }).map(String).sort();
/** @param {RegExp} message */
const refused = (message) => (/** @type {unknown} */ e) => e instanceof DeployError && message.test(e.message);
const TAKEN = refused(/^Nama ini sudah dipakai di server$/);

const MAIN = { id: "main", name: "Utama", createdAt: "2026-01-01T00:00:00.000Z", frozen: false, limits: null };
const BUDI = { ...MAIN, id: "sabc12", name: "Budi" };
/** @param {Record<string, unknown>[]} spaces */
const file = (...spaces) => JSON.stringify({ spaces, usedIds: spaces.map((s) => s.id) });

describe("readSpaces", () => {
  it("without spaces.json there is one space, and nothing is written to disk by reading", () => {
    const before = tree();
    const spaces = readSpaces(env.paths);
    assert.equal(spaces.length, 1);
    const [{ createdAt, ...main }] = spaces;
    assert.deepEqual(main, { id: MAIN_SPACE, name: "Utama", frozen: false, limits: null });
    assert.ok(Number.isFinite(Date.parse(createdAt)));
    assert.deepEqual(tree(), before);
  });

  /** @type {[string, string][]} */
  const broken = [
    ["not JSON", "{rusak"],
    ["empty file", ""],
    ["null", "null"],
    ["a list", "[]"],
    ["no spaces", '{"usedIds":["main"]}'],
    ["no usedIds", JSON.stringify({ spaces: [MAIN] })],
    ["usedIds with something else", JSON.stringify({ spaces: [MAIN], usedIds: ["main", 5] })],
    ["without main", file(BUDI)],
    ["main twice", file(MAIN, { ...MAIN, name: "Lain" })],
    ["the reserved panel space", file(MAIN, { ...BUDI, id: "panel" })],
    ["id that leaves the folder", file(MAIN, { ...BUDI, id: "../etc" })],
    ["same name in another case", file(MAIN, { ...BUDI, name: "UTAMA" })],
    ["name with a control character", file(MAIN, { ...BUDI, name: "Bu\ndi" })],
    ["frozen is not a boolean", file(MAIN, { ...BUDI, frozen: "no" })],
    ["frozen main", file({ ...MAIN, frozen: true })],
    ["limits missing", file(MAIN, { ...BUDI, limits: undefined })],
    ["limits incomplete", file(MAIN, { ...BUDI, limits: { memoryMb: 100 } })],
    ["createdAt is not a time", file(MAIN, { ...BUDI, createdAt: "kemarin" })],
    ["a space that is not an object", JSON.stringify({ spaces: [MAIN, null], usedIds: ["main"] })],
  ];
  for (const [what, text] of broken) {
    it(`broken file is an error that names its path, and is not overwritten: ${what}`, async () => {
      putSpaces(text);
      const named = (/** @type {unknown} */ e) => e instanceof DeployError && e.message.includes(env.paths.spaces);
      assert.throws(() => readSpaces(env.paths), named);
      await assert.rejects(createSpace(context(), { name: "Baru", limits: null }), named);
      await assert.rejects(updateSpace(context(), MAIN_SPACE, { name: "Baru" }), named);
      assert.equal(fs.readFileSync(env.paths.spaces, "utf8"), text);
    });
  }

  it("an unreadable file is an error, not an empty list", () => {
    fs.mkdirSync(env.paths.spaces, { recursive: true });
    assert.throws(() => readSpaces(env.paths), refused(/tidak dapat dibaca \(EISDIR\)/));
  });
});

describe("createSpace and updateSpace", () => {
  it("stores the space next to main: file 600, own folders 700", async () => {
    const space = await createSpace(context(), { name: "  Budi ", limits: { memoryMb: 460, diskMb: 10_000 } });
    assert.match(space.id, /^s[a-z0-9]{5}$/);
    assert.deepEqual(space, { id: space.id, name: "Budi", createdAt: "2026-11-24T10:00:01.000Z", frozen: false, limits: { memoryMb: 460, diskMb: 10_000 } });
    assert.deepEqual(readSpaces(env.paths).map((s) => s.id), [MAIN_SPACE, space.id]);
    assert.deepEqual(readSpaces(env.paths)[1], space);
    const mode = (/** @type {string} */ target) => fs.statSync(target).mode & 0o777;
    assert.equal(mode(env.paths.spaces), 0o600);
    for (const dir of [env.paths.spacesDir, env.paths.spacesState]) {
      assert.equal(mode(dir), 0o700);
      assert.equal(mode(path.join(dir, space.id)), 0o700);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(env.paths.spaces)).sort(), ["spaces", "spaces.json"]);
    assert.equal(fs.existsSync(env.paths.spacesLock), false);
  });

  it("name: 1 to 40 characters, no control characters, unique regardless of case", async () => {
    const c = context();
    for (const name of ["", "   ", "a".repeat(41), "a\u0000b", "a\u0085b", "a\u2028b", "Bu\u200bdi", "Bu\u202edi", "Bu\ufeffdi", /** @type {any} */ (undefined), /** @type {any} */ (5)]) {
      await assert.rejects(createSpace(c, { name, limits: null }), refused(/nama ruang/), JSON.stringify(name));
    }
    assert.equal(fs.existsSync(env.paths.spaces), false);
    await assert.rejects(createSpace(c, { name: "uTaMa", limits: null }), refused(/sudah dipakai/));
    const { id } = await createSpace(c, { name: "🙂".repeat(40), limits: null });
    // An emoji joined with U+200D is one visible character.
    await createSpace(c, { name: "Keluarga 👨\u200d👩\u200d👧", limits: null });
    await createSpace(c, { name: "Café", limits: null });
    await assert.rejects(createSpace(c, { name: "CAFE\u0301", limits: null }), refused(/sudah dipakai/));
    await assert.rejects(updateSpace(c, id, { name: "café" }), refused(/sudah dipakai/));
    assert.equal((await updateSpace(c, id, { name: "ani" })).name, "ani");
    assert.equal((await updateSpace(c, id, { name: "Ani" })).name, "Ani");
  });

  it("limits: null or two positive whole numbers", async () => {
    const c = context();
    /** @type {any[]} */
    const bad = [{}, 5, [], { memoryMb: 100 }, { memoryMb: 0, diskMb: 1 }, { memoryMb: 1.5, diskMb: 1 }, { memoryMb: "100", diskMb: 100 }];
    for (const limits of bad) await assert.rejects(createSpace(c, { name: "Budi", limits }), refused(/jatah/), JSON.stringify(limits));
    const { id } = await createSpace(c, { name: "Budi", limits: null });
    assert.deepEqual((await updateSpace(c, id, { limits: { memoryMb: 200, diskMb: 300 } })).limits, { memoryMb: 200, diskMb: 300 });
    assert.equal((await updateSpace(c, id, { limits: null })).limits, null);
  });

  it("updateSpace changes only what the patch names; other content of the file stays", async () => {
    const c = context();
    const { id } = await createSpace(c, { name: "Budi", limits: { memoryMb: 200, diskMb: 300 } });
    putSpaces(JSON.stringify({ ...stored(), later: { a: 1 } }));
    const before = stored();
    assert.equal((await updateSpace(c, id, { frozen: true })).frozen, true);
    before.spaces[1].frozen = true;
    assert.deepEqual(stored(), before);
    await assert.rejects(updateSpace(c, id, /** @type {any} */ ({ frozen: "yes" })), refused(/frozen/));
    await assert.rejects(updateSpace(c, id, /** @type {any} */ ({ id: "sxxxxx" })), refused(/id/));
    assert.deepEqual(stored(), before);
  });

  it("the main space can be renamed and limited without a second space, but not frozen", async () => {
    const c = context();
    await assert.rejects(updateSpace(c, MAIN_SPACE, { frozen: true }), refused(/ruang utama tidak dapat dibekukan/));
    assert.equal(fs.existsSync(env.paths.spaces), false);
    await updateSpace(c, MAIN_SPACE, { name: "Rumah", limits: { memoryMb: 500, diskMb: 1000 } });
    assert.deepEqual(readSpaces(env.paths).map((s) => [s.id, s.name, s.limits?.memoryMb]), [["main", "Rumah", 500]]);
  });

  it("an unknown space and the panel space cannot be changed", async () => {
    for (const id of ["szzzzz", PANEL_SPACE, "", "__proto__"]) {
      await assert.rejects(updateSpace(context(), id, { name: "Baru" }), refused(/ruang tidak ditemukan/));
    }
  });

  it("at most 20 spaces, main included", async () => {
    const c = context();
    for (let i = 1; i < 20; i++) await createSpace(c, { name: `Ruang ${i}`, limits: null });
    await assert.rejects(createSpace(c, { name: "Lebih", limits: null }), refused(/paling banyak 20 ruang/));
    assert.equal(readSpaces(env.paths).length, 20);
  });

  it("ids are never reused, also after a space is removed", async () => {
    const c = context();
    // The generator repeats itself on purpose: "saaaaa" twice, then "sbbbbb".
    let calls = 0;
    mock.method(crypto, "randomInt", () => (calls++ < 10 ? 0 : 1));
    const first = await createSpace(c, { name: "Budi", limits: null });
    const { spaces, ...rest } = stored();
    putSpaces(JSON.stringify({ ...rest, spaces: spaces.filter((/** @type {{ id: string }} */ s) => s.id !== first.id) }));
    assert.deepEqual(readSpaces(env.paths).map((s) => s.id), [MAIN_SPACE]);
    const second = await createSpace(c, { name: "Budi", limits: null });
    assert.deepEqual([first.id, second.id], ["saaaaa", "sbbbbb"]);
  });

  it("two concurrent createSpace calls both survive", async () => {
    const made = await Promise.all([createSpace(context(), { name: "Ani", limits: null }), createSpace(context(), { name: "Budi", limits: null })]);
    assert.deepEqual(readSpaces(env.paths).map((s) => s.id).sort(), [MAIN_SPACE, ...made.map((s) => s.id)].sort());
  });

  it("waits for the lock, and says so when it stays busy", async () => {
    const free = holdLock(env.paths.spacesLock, "space");
    await assert.rejects(createSpace(context(), { name: "Ani", limits: null }), refused(/daftar ruang sedang diubah proses lain/));
    assert.equal(fs.existsSync(env.paths.spaces), false);
    free();
    await createSpace(context(), { name: "Ani", limits: null });
  });
});

describe("spaceOf", () => {
  it("an app without `space` belongs to main; the panel app belongs to PANEL_SPACE, whatever its app.json says", async () => {
    const c = context();
    createAppAccount(c, "words");
    createAppAccount(c, "panel");
    assert.equal("space" in registration("words"), false);
    assert.equal(spaceOf(env.paths, "words"), MAIN_SPACE);
    assert.equal(spaceOf(env.paths, "panel"), PANEL_SPACE);
    const { id } = await createSpace(c, { name: "Budi", limits: null });
    assert.equal(spaceOf(env.paths, "words"), MAIN_SPACE);
    patchRegistration("panel", { space: id });
    assert.equal(spaceOf(env.paths, "panel"), PANEL_SPACE);
    // The way back out of a broken list goes through the panel app's own update.
    putSpaces("{rusak");
    assert.equal(spaceOf(env.paths, "panel"), PANEL_SPACE);
  });

  it("an unknown space in app.json, or a broken spaces.json, is refused and never becomes main", async () => {
    const c = context();
    createAppAccount(c, "words");
    for (const space of ["szzzzz", PANEL_SPACE, "", null, 5, ["main"], "Main"]) {
      patchRegistration("words", { space });
      assert.throws(() => spaceOf(env.paths, "words"), DeployError, JSON.stringify(space));
    }
    for (const text of ["{rusak", "", "null", "[]", "5"]) {
      fs.writeFileSync(appPaths(env.paths, "words").registration, text);
      assert.throws(() => spaceOf(env.paths, "words"), DeployError, text);
    }
    fs.writeFileSync(appPaths(env.paths, "words").registration, '{"name":"words"}');
    assert.equal(spaceOf(env.paths, "words"), MAIN_SPACE);
    putSpaces("{rusak");
    assert.throws(() => spaceOf(env.paths, "words"), refused(/daftar ruang rusak/));
  });

  it("an app that does not exist has no space", () => {
    for (const name of ["words", "../words", ""]) assert.throws(() => spaceOf(env.paths, name), refused(/belum terdaftar/));
  });

  it("the space survives changes to app.json and a deployment", async () => {
    const c = context();
    const { id } = await createSpace(c, { name: "Budi", limits: null });
    await registerApp(c, "words", { space: id });
    writeAppOrigin(env.paths, "words", { language: "node" });
    writeSetupRecord(env.paths, "words", { repo: 1, commits: [], secretsAt: null, stored: [], mayReplace: false });
    await deploy({ ...c, name: "words", sha: "abcdef1", archive: makeArchive(env.root, nodeManifest("words"), NODE_FILES), stableMs: 0 });
    await registerApp(c, "words", { rotateKey: true, space: id });
    assert.equal(spaceOf(env.paths, "words"), id);
  });
});

describe("spacePaths", () => {
  const OWN = ["backupConfig", "backupKept", "backupState", "databases", "databasesLock", "dnsConfig", "githubConfig", "githubPending"];

  it("spacePaths(main) equals paths; another space changes exactly eight paths", async () => {
    assert.deepEqual(spacePaths(env.paths, MAIN_SPACE), env.paths);
    assert.deepEqual(spacePaths(env.paths, PANEL_SPACE), env.paths);
    const { id } = await createSpace(context(), { name: "Budi", limits: null });
    const own = spacePaths(env.paths, id);
    const changed = Object.entries(own).filter(([key, value]) => value !== /** @type {Record<string, string>} */ (env.paths)[key]);
    assert.deepEqual(changed.map(([key]) => key).sort(), OWN);
    assert.deepEqual(Object.keys(own), Object.keys(env.paths));
    const etc = path.join(env.root, "etc/shiplite/spaces", id);
    const state = path.join(env.root, "var/lib/shiplite/spaces", id);
    assert.deepEqual(Object.fromEntries(changed), {
      githubConfig: `${etc}/github.json`,
      dnsConfig: `${etc}/dns.json`,
      backupConfig: `${etc}/backup.json`,
      backupKept: `${etc}/backup-kept.json`,
      githubPending: `${state}/github-pending.json`,
      backupState: `${state}/backup-state.json`,
      databases: `${etc}/databases.json`,
      databasesLock: `${state}/databases.lock`,
    });
  });

  it("an unknown space has no paths", () => {
    for (const id of ["szzzzz", "../..", "", "Main", /** @type {any} */ (undefined)]) {
      assert.throws(() => spacePaths(env.paths, id), refused(/ruang tidak ditemukan/));
    }
  });

  it("from inside one space, another space and main still get their own paths", async () => {
    const c = context();
    const a = await createSpace(c, { name: "Ani", limits: null });
    const b = await createSpace(c, { name: "Budi", limits: null });
    const inside = inSpace(c, a.id);
    assert.equal(inside.sys, c.sys);
    assert.deepEqual(inside.paths, spacePaths(env.paths, a.id));
    assert.deepEqual(inSpace(inside, b.id).paths, spacePaths(env.paths, b.id));
    assert.deepEqual(inSpace(inside, MAIN_SPACE).paths, env.paths);
    assert.deepEqual(inSpace(inside, PANEL_SPACE).paths, env.paths);
  });
});

describe("registering and removing apps in spaces", () => {
  /** @type {string} */
  let ani;
  /** @type {string} */
  let budi;
  beforeEach(async () => {
    ani = (await createSpace(context(), { name: "Ani", limits: null })).id;
    budi = (await createSpace(context(), { name: "Budi", limits: null })).id;
  });
  /** @param {string} name */
  const secretFile = (name) => path.join(appPaths(env.paths, name).shared, "data.txt");

  it("registering a name used in another space says only that the name is taken on this server", async () => {
    await registerApp(context(), "words", { space: ani });
    await registerApp(context(), "kasir", {});
    assert.equal(registration("words").space, ani);
    const before = fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8");
    for (const rotateKey of [false, true]) {
      await assert.rejects(registerApp(context(), "words", { space: budi, rotateKey }), TAKEN);
      await assert.rejects(registerApp(context(), "words", { rotateKey }), TAKEN);
      await assert.rejects(registerApp(context(), "kasir", { space: budi, rotateKey }), TAKEN);
    }
    assert.equal(fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8"), before);
    assert.equal(spaceOf(env.paths, "words"), ani);
    // In its own space the message still says what to do.
    await assert.rejects(registerApp(context(), "words", { space: ani }), /aplikasi "words" sudah terdaftar/);
  });

  it("the name of the panel is taken for every space but main", async () => {
    await assert.rejects(registerApp(context(), "panel", { space: ani }), TAKEN);
    assert.equal(fs.existsSync(appPaths(env.paths, "panel").dir), false);
    createAppAccount(context(), "panel");
    for (const rotateKey of [false, true]) {
      await assert.rejects(registerApp(context(), "panel", { space: ani, rotateKey }), TAKEN);
      await assert.rejects(registerApp(context(), "panel", { rotateKey }), refused(/panel-deploy/));
    }
  });

  it("an unknown space or a broken list registers nothing", async () => {
    for (const space of ["szzzzz", PANEL_SPACE, ""]) {
      await assert.rejects(registerApp(context(), "words", { space }), refused(/ruang tidak ditemukan/));
    }
    putSpaces("{rusak");
    await assert.rejects(registerApp(context(), "words", {}), refused(/daftar ruang rusak/));
    assert.equal(fs.existsSync(appPaths(env.paths, "words").dir), false);
  });

  it("re-registering a removed app's folder from another space is refused unless its data was purged", async () => {
    for (const [owner, others] of /** @type {[string, string[]][]} */ ([[ani, [budi, MAIN_SPACE]], [MAIN_SPACE, [ani, budi]]])) {
      // Never deployed, so there was no state.json before the removal.
      await registerApp(context(), "words", owner === MAIN_SPACE ? {} : { space: owner });
      fs.writeFileSync(secretFile("words"), "rahasia");
      await removeApp(context(), "words", { purge: false });
      for (const space of others) await assert.rejects(registerApp(context(), "words", { space }), TAKEN);
      assert.equal(isRegistered(env.paths, "words"), false);
      await registerApp(context(), "words", { space: owner });
      assert.equal(fs.readFileSync(secretFile("words"), "utf8"), "rahasia");
      await removeApp(context(), "words", { purge: true });
      await registerApp(context(), "words", { space: others[0] });
      assert.equal(fs.existsSync(secretFile("words")), false);
      await removeApp(context(), "words", { purge: true });
    }
  });

  it("the history of a removed app stays, and the owner at removal counts, not an earlier one", async () => {
    const c = context();
    await registerApp(c, "words", { space: ani });
    await deploy({ ...c, name: "words", sha: "abcdef1", archive: makeArchive(env.root, nodeManifest("words"), NODE_FILES), stableMs: 0 });
    patchRegistration("words", { space: budi });
    await removeApp(c, "words", { purge: false });
    const app = appPaths(env.paths, "words");
    assert.equal(readState(app, "words").history.length, 1);
    assert.equal(fs.statSync(app.state).mode & 0o777, 0o600);
    await assert.rejects(registerApp(c, "words", { space: ani }), TAKEN);
    await registerApp(c, "words", { space: budi });
    assert.equal(readState(app, "words").history.length, 1);
  });

  it("a purge that cannot move the folder away leaves the app with its owner, and can be repeated", async () => {
    const c = context();
    await registerApp(c, "words", { space: ani });
    await deploy({ ...c, name: "words", sha: "abcdef1", archive: makeArchive(env.root, nodeManifest("words"), NODE_FILES), stableMs: 0 });
    fs.writeFileSync(secretFile("words"), "rahasia");
    const { renameSync } = fs;
    const failing = mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
      if (from === appPaths(env.paths, "words").dir) throw new Error("EIO: gagal uji");
      renameSync(from, to);
    });
    await assert.rejects(removeApp(c, "words", { purge: true }), /gagal uji/);
    failing.mock.restore();
    assert.equal(spaceOf(env.paths, "words"), ani);
    await assert.rejects(registerApp(c, "words", {}), TAKEN);
    await removeApp(c, "words", { purge: true });
    await registerApp(c, "words", {});
    assert.equal(fs.existsSync(secretFile("words")), false);
  });

  it("a purge that stops between app.json and the folder leaves the folder to its space", async () => {
    const c = context();
    await registerApp(c, "words", { space: ani });
    await deploy({ ...c, name: "words", sha: "abcdef1", archive: makeArchive(env.root, nodeManifest("words"), NODE_FILES), stableMs: 0 });
    // What is on disk at that moment is what a killed process would leave.
    const { dir } = appPaths(env.paths, "words");
    const copy = `${env.root}/copy`;
    const { renameSync } = fs;
    mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
      if (from === dir) fs.cpSync(dir, copy, { recursive: true, verbatimSymlinks: true });
      renameSync(from, to);
    });
    await removeApp(c, "words", { purge: true });
    renameSync(copy, dir);
    assert.equal(isRegistered(env.paths, "words"), false);
    await assert.rejects(registerApp(c, "words", {}), TAKEN);
    await registerApp(c, "words", { space: ani });
  });

  it("the owner of a new folder is on disk before anything else is in it", async () => {
    const { dir, releases } = appPaths(env.paths, "words");
    const { mkdirSync } = fs;
    const failing = mock.method(fs, "mkdirSync", (/** @type {string} */ target, /** @type {any} */ options) => {
      if (target === releases) throw new Error("ENOSPC: gagal uji");
      return mkdirSync(target, options);
    });
    await assert.rejects(registerApp(context(), "words", { space: ani }), /gagal uji/);
    failing.mock.restore();
    assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
    await assert.rejects(registerApp(context(), "words", {}), TAKEN);
    await registerApp(context(), "words", { space: ani });
  });

  it("a folder left by Shiplite before spaces belongs to main, with and without state.json", async () => {
    const { dir, state } = appPaths(env.paths, "words");
    fs.mkdirSync(dir, { recursive: true });
    await assert.rejects(registerApp(context(), "words", { space: ani }), TAKEN);
    fs.writeFileSync(state, '{"name":"words","current":null,"previous":null,"history":[]}');
    await assert.rejects(registerApp(context(), "words", { space: ani }), TAKEN);
    await registerApp(context(), "words", {});
    assert.equal(spaceOf(env.paths, "words"), MAIN_SPACE);
  });

  it("a left folder whose owner cannot be read is refused for everyone, main included", async () => {
    const { dir, state } = appPaths(env.paths, "words");
    fs.mkdirSync(dir, { recursive: true });
    for (const text of ["{rusak", "null", '{"space":null}', '{"space":"szzzzz"}']) {
      fs.writeFileSync(state, text);
      // Only main, the terminal included, learns which file to repair.
      for (const space of [undefined, MAIN_SPACE]) {
        await assert.rejects(registerApp(context(), "words", { space }), (/** @type {Error} */ e) => e instanceof DeployError && e.message.includes(state), text);
      }
      await assert.rejects(registerApp(context(), "words", { space: ani }), TAKEN, text);
    }
    assert.equal(isRegistered(env.paths, "words"), false);
  });

  it("an app with an unreadable or unknown space can be removed, but its folder does not become main's", async () => {
    for (const break_ of [
      () => fs.writeFileSync(appPaths(env.paths, "words").registration, "{rusak"),
      () => patchRegistration("words", { space: "szzzzz" }),
    ]) {
      await registerApp(context(), "words", { space: ani });
      break_();
      for (const rotateKey of [false, true]) {
        await assert.rejects(registerApp(context(), "words", { space: budi, rotateKey }), TAKEN);
        await assert.rejects(registerApp(context(), "words", { rotateKey }), (/** @type {Error} */ e) => e instanceof DeployError && e.message.includes("app.json"));
      }
      await removeApp(context(), "words", { purge: false });
      await assert.rejects(registerApp(context(), "words", {}), DeployError);
      fs.rmSync(appPaths(env.paths, "words").dir, { recursive: true });
    }
  });

  it("a registration that fails halfway leaves the folder with its space, and can be tried again", async () => {
    // First a new folder, then one with data from before.
    for (const setup of [async () => {}, async () => {
      await registerApp(context(), "words", { space: ani });
      fs.writeFileSync(secretFile("words"), "rahasia");
      await removeApp(context(), "words", { purge: false });
    }]) {
      await setup();
      const failing = context({ runHook: (cmd) => (cmd === "chown" ? { status: 1, stdout: "", stderr: "gagal uji" } : undefined) });
      await assert.rejects(registerApp(failing, "words", { space: ani }), /gagal uji/);
      assert.equal(isRegistered(env.paths, "words"), false);
      await assert.rejects(registerApp(context(), "words", {}), TAKEN);
      await registerApp(context(), "words", { space: ani });
      await removeApp(context(), "words", { purge: true });
    }
  });

  it("authorized_keys cannot be written: the cancelled registration keeps the folder with its space", async () => {
    const failing = context({ runHook: (cmd, args) => (cmd === "chown" && args[0] === "-h" ? { status: 1, stdout: "", stderr: "gagal uji" } : undefined) });
    await assert.rejects(registerApp(failing, "words", { space: ani }), /gagal uji/);
    assert.equal(isRegistered(env.paths, "words"), false);
    await assert.rejects(registerApp(context(), "words", {}), TAKEN);
    await registerApp(context(), "words", { space: ani });
  });
});
