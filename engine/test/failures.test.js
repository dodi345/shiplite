// @ts-check
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { removeApp } from "../lib/app-admin.js";
import { restoreBackup, runBackup, writeBackupConfig } from "../lib/backup.js";
import { generateBackupKeys } from "../lib/backup-crypto.js";
import { deploy } from "../lib/deploy.js";
import { explain, openFailure, readFailures, recordFailure, updateFailures, withoutSecrets } from "../lib/failures.js";
import { appPaths, createAppAccount, readState, writeState } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { createSpace, setFrozen, spacePaths } from "../lib/spaces.js";
import { startFacts } from "../lib/unit-start.js";
import { createTestEnv, fakeProcesses, fakeSystem, holdLock, makeArchive, NODE_FILES, nodeManifest, withStreams } from "./helpers.js";

/** @typedef {import("../lib/failures.js").Failure} Failure */

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {ReturnType<typeof fakeSystem>} */
let fake;
beforeEach(() => {
  env = createTestEnv();
  fake = fakeSystem();
  createAppAccount(ctx(), "toko");
});
afterEach(() => env.cleanup());

const SHA = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0";
const ctx = () => ({ paths: env.paths, sys: fake.sys });
const app = () => appPaths(env.paths, "toko");
const entries = () => readFailures(env.paths, "toko").entries;
/** A time after the registration (the clock of fakeSystem). @param {number} minute */
const time = (minute) => new Date(Date.parse("2026-11-24T11:00:00.000Z") + minute * 60_000).toISOString();
/** @param {Partial<import("../lib/failures.js").FailureInput>} [over] */
const input = (over = {}) => ({ source: /** @type {const} */ ("server"), sha: SHA, title: null, branch: null, run: null, step: null, at: time(0), text: "", facts: {}, ...over });
/** One that the rules know. @param {string} variable @param {number} minute */
const missing = (variable, minute) => {
  const error = `env belum diisi: ${variable} (sudo shiplite env toko)`;
  return input({ at: time(minute), text: `[deploy] paket diterima: 1.0 MB\n${error}`, facts: { error } });
};
/** @param {Partial<Failure>} [over] @returns {Failure} */
const failure = (over = {}) => ({ id: "f1", at: time(0), source: "github", sha: SHA, title: null, branch: null, run: null, step: null, rule: null, values: {}, evidence: [], count: 1, ...over });
/** @param {"ok" | "failed" | "rollback"} result @param {string} at */
const inHistory = (result, at) => {
  const state = readState(app(), "toko");
  writeState(app(), { ...state, history: [...state.history, { release: "r", sha: SHA, at, result }] });
};
/** What went to the journal of the server. */
const journal = () => {
  /** @type {string[]} */
  const lines = [];
  const { run } = fake.sys;
  fake.sys.run = (cmd, args, opts) => {
    if (cmd === "logger") lines.push(opts?.input ?? "");
    return run(cmd, args, opts);
  };
  return lines;
};

describe("failures.json", () => {
  it("is only for root, keeps the newest 20 in order of time, and is not written when nothing changed", async () => {
    await updateFailures(ctx(), "toko", (now) => {
      assert.deepEqual(now, { build: null, entries: [] });
      return { build: null, entries: Array.from({ length: 21 }, (_, i) => failure({ id: `f${i}`, at: time(i) })).reverse() };
    });
    assert.equal(fs.statSync(app().failures).mode & 0o777, 0o600);
    assert.deepEqual(entries().map(({ id }) => id), Array.from({ length: 20 }, (_, i) => `f${i + 1}`));
    const { ino } = fs.statSync(app().failures);
    await updateFailures(ctx(), "toko", (now) => now);
    assert.equal(fs.statSync(app().failures).ino, ino);
    assert.deepEqual(fs.readdirSync(app().dir).filter((file) => file.includes("failures")), ["failures.json"], "no lock or temporary file stays");
  });

  it("what a process left that was killed while it wrote goes with the next one", async () => {
    fs.writeFileSync(`${app().failures}.tmp`, "{", { mode: 0o644 });
    await recordFailure(ctx(), "toko", missing("A_KEY", 0));
    assert.deepEqual(fs.readdirSync(app().dir).filter((file) => file.includes("failures")), ["failures.json"]);
    assert.equal(fs.statSync(app().failures).mode & 0o777, 0o600);
  });

  it("a build is kept as it is", async () => {
    const build = { id: 7, attempt: 2, status: /** @type {const} */ ("running"), sha: SHA, title: "Judul", url: "https://github.com/contoh/toko/actions/runs/7", startedAt: time(1) };
    await updateFailures(ctx(), "toko", (now) => ({ ...now, build }));
    assert.deepEqual(readFailures(env.paths, "toko"), { build, entries: [] });
  });

  it("broken, unknown or newer content reads as nothing, and one broken record does not hide the others", () => {
    const none = { build: null, entries: [] };
    assert.deepEqual(readFailures(env.paths, "toko"), none);
    for (const content of ["", "{", "null", "[]", "5", '"x"', "{}", '{"version":2,"build":null,"entries":[]}', '{"version":1}', '{"version":1,"build":5,"entries":{"0":1}}', '{"version":1,"build":{"id":"7"},"entries":[null,5,"x",[],{}]}']) {
      fs.writeFileSync(app().failures, content);
      assert.deepEqual(readFailures(env.paths, "toko"), none, content);
      assert.equal(openFailure(env.paths, "toko"), null, content);
    }
    const good = failure();
    const odd = { ...failure({ id: "f2", at: time(1) }), title: 5, run: { id: "x" }, values: { a: 1, b: "b" }, evidence: ["a", 3], count: -1, extra: true };
    fs.writeFileSync(app().failures, JSON.stringify({ version: 1, build: null, entries: [{ ...good, at: "kemarin" }, { ...good, source: "lain" }, odd, good] }));
    assert.deepEqual(entries(), [good, failure({ id: "f2", at: time(1), values: { b: "b" }, evidence: ["a"] })]);
    fs.rmSync(app().failures);
    fs.mkdirSync(app().failures);
    assert.deepEqual(readFailures(env.paths, "toko"), none);
  });

  it("records of an app that had this name before are not shown", async () => {
    await updateFailures(ctx(), "toko", () => ({
      build: { id: 7, attempt: 1, status: "failed", sha: SHA, title: null, url: "https://github.com/contoh/toko/actions/runs/7", startedAt: time(0) },
      entries: [failure()],
    }));
    await removeApp(ctx(), "toko", { purge: false });
    fake.sys.now = () => new Date(time(5));
    createAppAccount(ctx(), "toko");
    assert.ok(fs.existsSync(app().failures));
    assert.deepEqual(readFailures(env.paths, "toko"), { build: null, entries: [] });
    assert.equal(openFailure(env.paths, "toko"), null);
    await recordFailure(ctx(), "toko", missing("A_KEY", 6));
    assert.equal(entries().length, 1);
    assert.ok(!fs.readFileSync(app().failures, "utf8").includes('"f1"'));
  });

  it("a restored backup does not bring back the records of the app it was made of", async () => {
    /** @type {Map<string, Buffer>} */
    const objects = new Map();
    const s3 = /** @type {any} */ (withStreams({
      putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => void objects.set(key, Buffer.from(body)),
      getObject: async (/** @type {string} */ key) => objects.get(key),
      deleteObject: async (/** @type {string} */ key) => void objects.delete(key),
      listObjects: async (/** @type {string} */ prefix) => [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, body]) => ({ key, size: body.length, lastModified: "" })),
    }));
    const keys = generateBackupKeys();
    writeBackupConfig(env.paths, {
      endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com", bucket: "backup", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "x".repeat(30),
      region: "auto", publicKey: keys.publicKey, includeEnv: true, retention: DEFAULT_RETENTION,
    });
    const ship = (/** @type {object} */ over = {}) =>
      deploy({ ...ctx(), name: "toko", sha: SHA, archive: makeArchive(env.root, nodeManifest("toko", { shared: ["data"], backup: ["data"], ...over }), NODE_FILES), stableMs: 0 });
    await ship();
    fs.writeFileSync(path.join(app().shared, "data", "isi.txt"), "isi");
    await assert.rejects(ship({ required_env: ["A_KEY"] }), /env belum diisi/);
    assert.equal(entries().length, 1);
    assert.equal((await runBackup({ ...ctx(), s3: () => s3 })).toko?.ok, true);
    await removeApp(ctx(), "toko", { purge: true });
    createAppAccount(ctx(), "toko");
    await ship();
    await restoreBackup(ctx(), s3, "toko", "latest", keys.privateKey, { withEnv: true });
    assert.equal(fs.readFileSync(path.join(app().shared, "data", "isi.txt"), "utf8"), "isi");
    assert.deepEqual(readFailures(env.paths, "toko"), { build: null, entries: [] });
  });

  it("nothing is written for an app that is not registered", async () => {
    await removeApp(ctx(), "toko", { purge: false });
    const files = fs.readdirSync(app().dir);
    await updateFailures(ctx(), "toko", () => assert.fail("asked for a change"));
    await recordFailure(ctx(), "toko", missing("A_KEY", 1));
    await recordFailure(ctx(), "never", missing("A_KEY", 1));
    assert.deepEqual(fs.readdirSync(app().dir), files);
    assert.equal(fs.existsSync(appPaths(env.paths, "never").dir), false);
  });
});

describe("recordFailure", () => {
  it("the same cause in a row is one record with a count, the newest time and commit, and the same id", async () => {
    for (const minute of [0, 1, 2]) await recordFailure(ctx(), "toko", { ...missing("A_KEY", minute), sha: `${minute}`.repeat(40) });
    const [first, ...rest] = entries();
    assert.deepEqual(rest, []);
    assert.deepEqual([first?.count, first?.at, first?.sha, first?.rule], [3, time(2), "2".repeat(40), "variables-missing"]);
    const id = first?.id;
    await recordFailure(ctx(), "toko", missing("B_KEY", 3));
    await recordFailure(ctx(), "toko", missing("A_KEY", 4));
    assert.deepEqual(entries().map(({ count }) => count), [3, 1, 1], "another cause in between");
    assert.equal(entries()[0]?.id, id);
    assert.equal(new Set(entries().map((entry) => entry.id)).size, 3);
    inHistory("ok", time(5));
    await recordFailure(ctx(), "toko", missing("A_KEY", 6));
    assert.deepEqual(entries().map(({ count }) => count), [3, 1, 1, 1], "a version worked in between");
  });

  it("a run on GitHub is counted once per attempt, also when two rounds record it", async () => {
    const run = { id: 7, attempt: 1, url: "https://github.com/contoh/toko/actions/runs/7" };
    const again = (/** @type {number} */ attempt) => recordFailure(ctx(), "toko", input({ source: "github", text: "aneh", run: { ...run, attempt } }));
    await again(1);
    await again(1);
    assert.deepEqual(entries().map(({ count }) => count), [1]);
    await again(2);
    assert.deepEqual(entries().map(({ count, run: last }) => [count, last?.attempt]), [[2, 2]]);
  });

  it("two unknown causes are only the same when their evidence is", async () => {
    await recordFailure(ctx(), "toko", input({ at: time(0) }));
    await recordFailure(ctx(), "toko", input({ at: time(1) }));
    assert.equal(entries().length, 2, "no evidence");
    for (const [minute, line] of /** @type {[number, string][]} */ ([[2, "aneh satu"], [3, "aneh satu"], [4, "aneh dua"]])) await recordFailure(ctx(), "toko", input({ at: time(minute), text: line }));
    assert.deepEqual(entries().slice(2).map(({ rule, evidence, count }) => [rule, evidence, count]), [[null, ["aneh satu"], 2], [null, ["aneh dua"], 1]]);
  });

  it("secrets are hidden in the evidence, the values and the commit title: of .env in every spelling, and of its databases", async () => {
    const connection = { engine: "mariadb", host: "127.0.0.1", port: 3306, database: "toko", user: "toko", password: "s4ndi-basis-data", tls: "off", ca: null, options: "" };
    const old = { ...connection, password: "s4ndi-basis-lama" };
    fs.mkdirSync(path.dirname(env.paths.databases), { recursive: true });
    fs.writeFileSync(
      env.paths.databases,
      JSON.stringify({
        version: 1,
        databases: [{ id: "dabcdefgh", name: "toko", origin: "created", connection, backup: false, connectionLimit: 10, createdAt: time(0), links: [{ app: "toko", variables: [] }], previous: [{ connection: old, until: time(9) }], pending: null }],
      }),
    );
    fs.writeFileSync(app().env, ['DB_PASSWORD="ab\\"cd-rahasia"', "  API_KEY = kunci-spasi", "API_KEY=kunci-kedua", "SALINAN='nilai $& .* panjang'", "APP_ENV=production"].join("\n"));
    const secrets = ['ab"cd-rahasia', 'ab\\"cd-rahasia', "kunci-spasi", "kunci-kedua", "nilai $& .* panjang", connection.password, old.password];
    const text = [...secrets.map((secret) => `error ${secret} production`), `${"x".repeat(1990)}kunci-kedua error`].join("\n");
    await recordFailure(ctx(), "toko", input({ text, title: "Ganti kunci-kedua", step: "Build kunci-spasi" }));
    const stored = fs.readFileSync(app().failures, "utf8");
    for (const secret of [...secrets, "kunci-kedu", "rahasia\\\\", "basis"]) assert.ok(!stored.includes(JSON.stringify(secret).slice(1, -1)), secret);
    const [entry] = entries();
    assert.equal(entry?.evidence[0], "error <rahasia> production");
    assert.deepEqual([entry?.title, entry?.step], ["Ganti <rahasia>", "Build <rahasia>"]);
  });

  it("a value with a comment behind it: systemd joins them, and the part in front is the secret", async () => {
    const lines = ['DB_PASSWORD="Kw7RahasiaSekali92xQ" # sandi baru', "API_KEY='kunci-satu'#lama", "SMTP_PASSWORD=kunci-dua # lama", 'A_TOKEN="ab\\"cd-tiga" ; lama', 'NOTE_KEY="kata7 #1 di sini"'];
    fs.writeFileSync(app().env, lines.join("\n"));
    const text = ["login dengan Kw7RahasiaSekali92xQ# sandi baru ditolak", "error kunci-satu", "error kunci-dua", 'error ab"cd-tiga', "error kata7 #1 di sini, kata7"].join("\n");
    await recordFailure(ctx(), "toko", input({ text }));
    assert.deepEqual(entries()[0]?.evidence, ["login dengan <rahasia># sandi baru ditolak", "error <rahasia>", "error <rahasia>", "error <rahasia>", "error <rahasia>, kata7"]);
  });

  it("the passwords are those of the databases in the space of the app", async () => {
    const { id } = await createSpace(ctx(), { name: "Budi", limits: null });
    createAppAccount(ctx(), "warung", { space: id });
    const { databases } = spacePaths(env.paths, id);
    assert.notEqual(databases, env.paths.databases);
    const connection = { engine: "mariadb", host: "127.0.0.1", port: 3306, database: "warung", user: "warung", password: "s4ndi-ruang-budi", tls: "off", ca: null, options: "" };
    fs.mkdirSync(path.dirname(databases), { recursive: true });
    fs.writeFileSync(
      databases,
      JSON.stringify({ version: 1, databases: [{ id: "dabcdefgh", name: "warung", origin: "created", connection, backup: false, connectionLimit: 10, createdAt: time(0), links: [{ app: "warung", variables: [] }], previous: [], pending: null }] }),
    );
    await recordFailure(ctx(), "warung", input({ text: "error: s4ndi-ruang-budi ditolak" }));
    assert.deepEqual(readFailures(env.paths, "warung").entries[0]?.evidence, ["error: <rahasia> ditolak"]);
  });

  it("a secret that is longer than a line may be is hidden before the line is cut", async () => {
    const secret = `awal-rahasia-${"k".repeat(2500)}`;
    fs.writeFileSync(app().env, `APP_SECRET=${secret}\n`);
    await recordFailure(ctx(), "toko", input({ text: `error: ${secret}` }));
    assert.deepEqual(entries()[0]?.evidence, ["error: <rahasia>"]);
  });

  it("a title, a branch and a step are cut between characters, and have no half character or command from outside", async () => {
    const long = `${"b".repeat(199)}😀`;
    const outside = "a\ud83db\x1b[2Jc\u202e";
    for (const known of [true, false]) {
      if (!known) {
        fs.rmSync(app().env);
        fs.mkdirSync(app().env);
      }
      for (const [text, stored] of [[long, "b".repeat(199)], [outside, "abc"]]) {
        await recordFailure(ctx(), "toko", input({ source: "github", title: text, branch: text, step: text, at: time(entries().length), text: "" }));
        const last = entries().at(-1);
        assert.deepEqual([last?.title, last?.branch, last?.step], [stored, stored, stored], String(known));
      }
    }
  });

  it("a secret with a character in it that cannot be seen is hidden, on either side", async () => {
    fs.writeFileSync(app().env, "A=kunci-panjang-satu\nB=kunci\u200bpanjang\u200bdua\n");
    const text = "x kunci-pan\u200bjang-satu y kunci\u200bpanjang\u200bdua z";
    assert.equal(withoutSecrets(ctx(), "toko", text), "x <rahasia> y <rahasia> z");
    await recordFailure(ctx(), "toko", input({ title: text }));
    assert.equal(entries()[0]?.title, "x <rahasia> y <rahasia> z");
  });

  it("an app without a .env has no secrets in it: its log is kept", async () => {
    fs.rmSync(app().env);
    await recordFailure(ctx(), "toko", missing("A_KEY", 0));
    assert.equal(entries()[0]?.rule, "variables-missing");
    assert.notDeepEqual(entries()[0]?.evidence, []);
  });

  it("without all of the secrets nothing of the log is kept, only that it failed", async () => {
    const lines = journal();
    fs.mkdirSync(path.dirname(env.paths.databases), { recursive: true });
    fs.writeFileSync(env.paths.databases, "{");
    await recordFailure(ctx(), "toko", missing("A_KEY", 0));
    fs.rmSync(env.paths.databases);
    fs.rmSync(app().env);
    fs.mkdirSync(app().env); // EISDIR
    await recordFailure(ctx(), "toko", missing("A_KEY", 1));
    assert.deepEqual(entries().map(({ rule, values, evidence }) => [rule, values, evidence]), [[null, {}, []], [null, {}, []]]);
    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? "", /^\[failures\] toko: log tidak disimpan: /);
  });

  it("with more secrets than can be hidden: no evidence, and the cause only when nothing of a secret is in its values", async () => {
    const lines = journal();
    const long = Array.from({ length: 100 }, (_, i) => `KEY_${i}=${crypto.createHash("sha512").update(String(i)).digest("hex").repeat(30)}`);
    fs.writeFileSync(app().env, [...long, "PART=awalan-rahasia-toko"].join("\n"));
    const module = (/** @type {string} */ name, /** @type {number} */ minute) => input({ source: "github", at: time(minute), text: `Error: Cannot find module '${name}'\n##[error]Process completed with exit code 1.` });
    await recordFailure(ctx(), "toko", module("express", 0));
    await recordFailure(ctx(), "toko", module("x-rahasia-toko", 1));
    await recordFailure(ctx(), "toko", module(`gh${"p_"}0123456789abcdefghij`, 2));
    await recordFailure(ctx(), "toko", input({ at: time(3), facts: { error: "paket lebih dari 1 GB" }, text: "paket lebih dari 1 GB" }));
    assert.deepEqual(entries().map(({ rule, values, evidence }) => [rule, values, evidence]), [
      ["module-not-found", { module: "express", kind: "package" }, []],
      [null, {}, []],
      ["module-not-found", { module: "<rahasia>", kind: "package" }, []],
      ["package-too-large", {}, []],
    ]);
    assert.match(lines[0] ?? "", /^\[failures\] toko: log tidak disimpan: /);
    assert.doesNotMatch(fs.readFileSync(app().failures, "utf8"), /x-rahasia/);
  });

  it("a .env of any size keeps nobody waiting: above 512 KB its secrets are not known", async () => {
    const lines = journal();
    const list = JSON.stringify(Array(740).fill("kunci-ulang-1"));
    const envOf = (/** @type {number} */ bytes) => {
      let text = "";
      for (let i = 0; text.length + list.length + 20 < bytes; i++) text += `DAFTAR_${i}=${list}\n`;
      return text;
    };
    /** @type {(sizeOfEnv: number, minute: number) => Promise<number>} */
    const record = async (size, minute) => {
      fs.writeFileSync(app().env, envOf(size));
      const start = process.cpuUsage();
      await recordFailure(ctx(), "toko", input({ at: time(minute), title: "Judul", text: `error: kunci-ulang-1 ${minute}` }));
      const { user, system } = process.cpuUsage(start);
      return (user + system) / 1000;
    };
    for (const [size, minute] of /** @type {const} */ ([[500 * 1024, 0], [600 * 1024, 1], [16 * 1024 * 1024, 2]])) {
      const ms = await record(size, minute);
      assert.ok(ms < 1500, `${size} bytes: ${ms.toFixed(0)} ms`); // 16 MB took 17 seconds
    }
    assert.deepEqual(entries().map(({ rule, evidence }) => [rule, evidence]), [[null, ["error: <rahasia> 0"]], [null, []], [null, []]]);
    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? "", /^\[failures\] toko: log tidak disimpan: .*512 KB/);
  });

  it("in a frozen space nothing of the log is kept", async () => {
    const { id } = await createSpace(ctx(), { name: "Budi", limits: null });
    createAppAccount(ctx(), "beku", { space: id });
    await setFrozen(ctx(), id, true, () => {});
    await recordFailure(ctx(), "beku", input({ text: "error: baris log aplikasi" }));
    const [entry] = readFailures(env.paths, "beku").entries;
    assert.deepEqual([entry?.sha, entry?.rule, entry?.evidence], [SHA, null, []]);
    assert.ok(!fs.readFileSync(appPaths(env.paths, "beku").failures, "utf8").includes("baris log"));
  });

  it("of a log on GitHub only the step that failed counts; a first line that may be cut is left out", async () => {
    const at = "2026-11-24T10:59:00.0000000Z";
    const lines = ["##[group]Run npm test", "error: langkah satu", "##[endgroup]", "##[group]Run npm run build", "error: langkah dua", "##[error]Process completed with exit code 1.", "##[group]Run rm key", "error: sesudahnya"];
    await recordFailure(ctx(), "toko", input({ source: "github", step: "Build", text: lines.map((line) => `${at} ${line}`).join("\n") }));
    const [entry] = entries();
    assert.equal(entry?.step, "Build");
    assert.match(entry?.evidence.join("\n") ?? "", /langkah dua/);
    assert.doesNotMatch(entry?.evidence.join("\n") ?? "", /langkah satu|sesudahnya|2026-11-24T/);

    await recordFailure(ctx(), "toko", input({ at: time(1), text: `error: potongan-rahasia ${"x".repeat(100)}\n${"error: y\n".repeat(60_000)}` }));
    assert.doesNotMatch(fs.readFileSync(app().failures, "utf8"), /potongan/);
    await recordFailure(ctx(), "toko", input({ at: time(2), text: "error z".repeat(100_000) }));
    assert.deepEqual(entries().at(-1)?.evidence, [], "one line without an end");
  });

  it("one record is at most 4 KB, whatever the letters are", async () => {
    await recordFailure(ctx(), "toko", input({ text: "error \u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\u{1f525}\n".repeat(30) + "error terakhir", title: "\u{1f525}".repeat(500) }));
    const [entry] = entries();
    assert.ok(Buffer.byteLength(JSON.stringify(entry)) <= 4096);
    assert.equal(entry?.evidence.at(-1), "error terakhir");
    assert.ok((entry?.evidence.length ?? 0) > 3);
  });

  it("never throws: a file or lock that cannot be written goes to the journal", async () => {
    const lines = journal();
    fs.mkdirSync(app().failures);
    await recordFailure(ctx(), "toko", missing("A_KEY", 0));
    fs.rmdirSync(app().failures);
    const free = holdLock(app().failuresLock, "deploy");
    await recordFailure(ctx(), "toko", missing("A_KEY", 1));
    free();
    assert.deepEqual(entries(), []);
    assert.equal(lines.length, 2);
    for (const line of lines) assert.match(line, /^\[failures\] toko: kegagalan tidak dicatat: /);
    assert.deepEqual(fs.readdirSync(app().dir).filter((file) => file.includes("failures")), []);
    fake.sys.run = () => {
      throw new Error("no journal");
    };
    await recordFailure(ctx(), "toko", input({ at: "not a time" }));
  });

  it("a password that is the name of the app is hidden only where a password stands", async () => {
    createAppAccount(ctx(), "toko-buku-kita");
    fs.writeFileSync(appPaths(env.paths, "toko-buku-kita").env, "DB_PASSWORD=toko-buku-kita\n");
    await recordFailure(ctx(), "toko-buku-kita", input({ text: "Error: /srv/apps/toko-buku-kita/current rusak\nError: mysql://admin:toko-buku-kita@127.0.0.1/kita ditolak\n" }));
    const text = readFailures(env.paths, "toko-buku-kita").entries[0]?.evidence.join("\n") ?? "";
    assert.match(text, /\/srv\/apps\/toko-buku-kita\/current rusak/);
    assert.match(text, /mysql:\/\/admin:<rahasia>@127/);
  });
});

describe("openFailure and explain", () => {
  it("the newest one is open until a version works; a failed deployment does not close it", async () => {
    assert.equal(openFailure(env.paths, "toko"), null);
    inHistory("ok", time(0));
    // GitHub writes its times without milliseconds.
    await updateFailures(ctx(), "toko", (now) => ({ ...now, entries: [failure({ at: time(1).replace(".000Z", "Z") }), failure({ id: "f2", at: time(2).replace(".000Z", "Z") })] }));
    assert.equal(openFailure(env.paths, "toko")?.id, "f2");
    inHistory("failed", time(3));
    assert.equal(openFailure(env.paths, "toko")?.id, "f2");
    inHistory("rollback", time(4));
    assert.equal(openFailure(env.paths, "toko"), null);
  });

  it("one from while a version was deployed is only solved by that version when it is of the same commit", async () => {
    const other = "b".repeat(40);
    const state = readState(app(), "toko");
    writeState(app(), { ...state, history: [{ release: "r", sha: SHA, at: time(2), doneAt: time(4), result: "ok" }] });
    for (const [sha, minute, isOpen] of /** @type {[string, number, boolean][]} */ ([[SHA, 1, false], [SHA, 3, false], [SHA, 5, true], [other, 1, false], [other, 3, true], [other, 5, true]])) {
      await updateFailures(ctx(), "toko", (now) => ({ ...now, entries: [failure({ sha, source: "server", at: time(minute) })] }));
      assert.equal(openFailure(env.paths, "toko") !== null, isOpen, `${sha.slice(0, 4)} ${minute}`);
    }
    // Of a version of Shiplite that did not write when it was done.
    writeState(app(), { ...state, history: [{ release: "r", sha: SHA, at: time(2), result: "ok" }] });
    await updateFailures(ctx(), "toko", (now) => ({ ...now, entries: [failure({ at: time(3) })] }));
    assert.ok(openFailure(env.paths, "toko"));
  });

  it("words do not speak of evidence when none was kept", () => {
    assert.match(explain(failure({ evidence: ["harga?"] })).fix, /bukti/);
    const { known, fix } = explain(failure());
    assert.equal(known, false);
    assert.doesNotMatch(fix, /bukti/);
    assert.match(fix, /log lengkapnya/);
  });

  it("the words come from the rule; one that this version does not know is not known", () => {
    const run = { id: 7, attempt: 1, url: "https://github.com/contoh/toko/actions/runs/7" };
    const stored = failure({ title: "Judul commit", branch: "main", run, step: "Build", evidence: ["x"], count: 2 });
    const unknown = explain({ ...stored, rule: "from-a-newer-version" });
    assert.deepEqual([unknown.known, unknown.title, unknown.action], [false, explain(stored).title, explain(stored).action]);
    const known = explain({ ...stored, rule: "variables-missing", values: { names: "A_KEY" } });
    assert.equal(known.known, true);
    assert.notEqual(known.title, unknown.title);
    const { title, text, fix, action, ...rest } = known;
    for (const words of [title, text, fix]) assert.equal(typeof words, "string");
    assert.deepEqual(rest, { id: "f1", at: time(0), source: "github", sha: SHA, commitTitle: "Judul commit", branch: "main", known: true, step: "Build", run, count: 2, evidence: ["x"] });
  });
});

describe("startFacts", () => {
  const UNIT = "app@toko.service";
  /** @param {string} answer of systemctl show @param {string} [sockets] of ss */
  const facts = (answer, sockets = "") =>
    startFacts(fakeSystem({ runHook: (_cmd, args) => (args.includes("ss") ? { status: 0, stdout: sockets, stderr: "" } : args.includes(UNIT) ? { status: 0, stdout: answer, stderr: "" } : undefined) }).sys, UNIT, { root: env.root });

  it("only the ports of its own processes, not those of another app or of a process that calls itself one of them", () => {
    const processes = fakeProcesses(env.root);
    processes.set(UNIT, [{ exe: "/opt/runtimes/node/24/bin/node" }, { exe: "/opt/runtimes/node/24/bin/node" }]); // 101, 102
    processes.set("app@lain.service", [{ exe: "/opt/runtimes/node/24/bin/node" }]); // 103
    const inner = path.join(env.root, "sys/fs/cgroup/system.slice", UNIT, "inner");
    fs.mkdirSync(inner);
    fs.writeFileSync(path.join(inner, "cgroup.procs"), "110\n");
    const sockets = [
      'LISTEN 0      511         127.0.0.1:3000       0.0.0.0:*    users:(("node",pid=101,fd=21))',
      'LISTEN 0      511              [::]:3000          [::]:*    users:(("node",pid=101,fd=22))',
      'LISTEN 0      511                 *:8080             *:*    users:(("node",pid=900,fd=18),("node",pid=102,fd=18))',
      'LISTEN 0      511         127.0.0.1:9229       0.0.0.0:*    users:(("a b",pid=110,fd=3))',
      'LISTEN 0      511         127.0.0.1:4301       0.0.0.0:*    users:(("node",pid=103,fd=21))',
      'LISTEN 0      511         127.0.0.1:4302       0.0.0.0:*    users:(("x",pid=101,fd=3)",pid=103,fd=21))',
      "LISTEN 0      4096       127.0.0.53%lo:53           0.0.0.0:*",
    ].join("\n");
    assert.deepEqual(facts(`Result=success\nExecMainStatus=0\nControlGroup=/system.slice/${UNIT}\n`, sockets), { oom: false, exitCode: null, ended: false, ports: [3000, 8080, 9229] });
  });

  it("how it ended: out of memory, or a code; the number of a signal is no code", () => {
    assert.deepEqual(facts("Result=oom-kill\nExecMainStatus=9\nControlGroup=\n"), { oom: true, exitCode: null, ended: false, ports: [] });
    assert.deepEqual(facts("Result=exit-code\nExecMainStatus=127\nControlGroup=\n"), { oom: false, exitCode: 127, ended: false, ports: [] });
    assert.deepEqual(facts("Result=signal\nExecMainStatus=9\nControlGroup=/gone\n"), { oom: false, exitCode: null, ended: false, ports: [] });
    assert.deepEqual(facts("ControlGroup=/\n", 'LISTEN 0 1 *:80 *:* users:(("x",pid=1,fd=1))'), { oom: false, exitCode: null, ended: false, ports: [] });
  });

  it("never throws", () => {
    const { sys } = fakeSystem();
    sys.run = () => {
      throw new Error("no answer");
    };
    assert.deepEqual(startFacts(sys, UNIT, { since: "c1", root: env.root }), {});
  });

  it("no command that it runs can keep the old version away for long", () => {
    fakeProcesses(env.root).set(UNIT, [{ exe: "/opt/runtimes/node/24/bin/node" }]);
    const waiting = fakeSystem({ runHook: (_cmd, args) => (args.includes("show") ? { status: 0, stdout: `Result=success\nExecMainStatus=0\nControlGroup=/system.slice/${UNIT}\n`, stderr: "" } : undefined) });
    startFacts(waiting.sys, UNIT, { since: "c1", root: env.root });
    assert.deepEqual(waiting.calls.map((call) => call.split(" ").slice(0, 3).join(" ")), ["timeout 5 systemctl", "timeout 5 journalctl", "timeout 5 ss"]);
  });
});
