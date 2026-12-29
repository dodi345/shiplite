// @ts-check
// Quotas per space: slices and drop-ins on disk, what is read back from systemd and the kernel, and the disk quota.
// systemctl, systemd-run and du are fakes; what systemd does with these files was tried in a container.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { handleRequest } from "../lib/agent.js";
import { registerApp, removeApp } from "../lib/app-admin.js";
import { backupAllSpaces, restoreAndStart } from "../lib/backup-admin.js";
import { writeBackupConfig } from "../lib/backup.js";
import { generateBackupKeys } from "../lib/backup-crypto.js";
import { execArgs, main } from "../lib/cli.js";
import { updateDatabases } from "../lib/databases.js";
import { deploy, restartApp, rollback } from "../lib/deploy.js";
import { DeployError } from "../lib/errors.js";
import { appPaths, createAppAccount, maskUserManager, servesFiles } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { createSpace, inSpace, readSpaces, updateSpace } from "../lib/spaces.js";
import { checkDiskQuota, measureDisk, readSpaceUsage, suggestLimits, syncSpaceUnits } from "../lib/space-units.js";
import { workerDropIn, workerUnit } from "../lib/workers.js";
import { createTestEnv, fakeSystem, holdLock, makeArchive, NODE_FILES, nodeManifest } from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** What du answers, in MB; null = du fails. @type {number | null} */
let duMb;
/** Folders of the last du. @type {string[]} */
let measured;
/** ControlGroup per unit. @type {Record<string, string>} */
let groups;
/** MainPID per unit. @type {Record<string, number>} */
let pids;
let systemdAnswers = true;

beforeEach(() => {
  env = createTestEnv();
  duMb = 10;
  measured = [];
  groups = {};
  pids = {};
  systemdAnswers = true;
  put(path.join(env.root, "proc", "meminfo"), "MemTotal:        2048000 kB\nMemFree: 1 kB\nSwapTotal:       1024000 kB\n");
});
afterEach(() => env.cleanup());

/** @param {string} file @param {string} text */
function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const read = (/** @type {string} */ file) => fs.readFileSync(file, "utf8");
const lines = (/** @type {string} */ file) => read(file).split("\n").filter((line) => line !== "" && !line.startsWith("#"));

/** @type {NonNullable<import("./helpers.js").FakeOptions["runHook"]>} */
function runHook(cmd, args) {
  if (args.includes("du")) {
    measured = args.filter((arg) => arg.startsWith("/"));
    return duMb === null ? { status: 1, stdout: "", stderr: "du: gagal" } : { status: 0, stdout: `${duMb * 1024}\ttotal\n`, stderr: "" };
  }
  if (cmd === "systemctl" && args[0] === "daemon-reload" && !systemdAnswers) return { status: 1, stdout: "", stderr: "Transport endpoint is not connected" };
  if (cmd === "systemctl" && args[0] === "show" && args.includes("ControlGroup")) {
    if (!systemdAnswers) return { status: 1, stdout: "", stderr: "Transport endpoint is not connected" };
    const units = args.filter((arg) => arg.endsWith(".service"));
    return { status: 0, stdout: units.map((unit) => `MainPID=${pids[unit] ?? 0}\nControlGroup=${groups[unit] ?? ""}\nId=${unit}\n`).join("\n"), stderr: "" };
  }
  return undefined;
}
const offline = /** @type {typeof fetch} */ (async () => {
  throw new Error("no network");
});
function context() {
  const fake = fakeSystem({ runHook });
  return { ...fake, ctx: { paths: env.paths, sys: fake.sys, stableMs: 0, workerStableMs: 0, healthTimeoutMs: 5_000, fetch: offline } };
}
/** @param {Record<string, unknown>} request @param {unknown} [spaces] */
async function ask(request, spaces = "*") {
  const { ctx, calls, logs } = context();
  const response = /** @type {{ ok: boolean, data?: any, error?: string }} */ (await handleRequest({ ...request, spaces }, { ...ctx, admin: true }));
  return { ...response, calls, logs };
}

const LIMITS = { memoryMb: 500, diskMb: 1000 };
const FULL = (/** @type {unknown} */ error) => error instanceof DeployError && /1200 MB/.test(error.message) && /1000 MB/.test(error.message) && /[Hh]apus/.test(error.message);

const slice = (/** @type {string} */ id) => path.join(env.paths.systemdDir, `shiplite-${id}.slice`);
const appSpaceFile = (/** @type {string} */ name) => path.join(appPaths(env.paths, name).dropInDir, "20-space.conf");
const workerSpaceFile = (/** @type {string} */ name, /** @type {string} */ worker) => path.join(path.dirname(workerDropIn(env.paths, name, worker)), "20-space.conf");
/** @param {string} name @param {import("../lib/spaces.js").SpaceLimits | null} [limits] */
const newSpace = async (name, limits = null) => (await createSpace(context().ctx, { name, limits })).id;

let port = 4300;
let sha = 0xa1b2c30;
/** @param {string} name @param {string} [space] @param {Record<string, unknown>} [over] */
async function deployed(name, space, over = {}) {
  const { ctx, calls, logs } = context();
  createAppAccount(ctx, name, { space });
  await deployAgain(name, over, ctx);
  return { ctx, calls, logs };
}
/** @param {string} name @param {Record<string, unknown>} [over] @param {ReturnType<typeof context>["ctx"]} [ctx] */
async function deployAgain(name, over = {}, ctx = context().ctx) {
  const archive = makeArchive(env.root, nodeManifest(name, { port: port++, ...over }), NODE_FILES);
  await deploy({ ...ctx, name, sha: (sha++).toString(16), archive });
}
const WORKER = { workers: { antre: { start: ["node", "dist/server.js"] } } };

describe("syncSpaceUnits", () => {
  it("one space without limits: apps are in shiplite-main.slice, with no memory limit", async () => {
    await deployed("words", undefined, WORKER);
    for (const file of [appSpaceFile("words"), workerSpaceFile("words", "antre")]) fs.rmSync(file);
    const { ctx, calls } = context();
    await syncSpaceUnits(ctx);
    assert.deepEqual(lines(slice("main")), ["[Unit]", "Description=Shiplite space main", "[Slice]", "CPUWeight=100"]);
    assert.deepEqual(lines(appSpaceFile("words")), ["[Service]", "Slice=shiplite-main.slice"]);
    assert.ok(lines(workerSpaceFile("words", "antre")).includes("Slice=shiplite-main.slice"));
    assert.deepEqual(calls, ["systemctl daemon-reload"], "nothing is restarted");
  });

  it("changing limits rewrites the slice and reloads systemd, without restarting an app", async () => {
    const id = await newSpace("Budi", { memoryMb: 1000, diskMb: 5000 });
    await deployed("toko", id);
    await syncSpaceUnits(context().ctx);
    // Half of the RAM, so half of the swap.
    assert.deepEqual(lines(slice(id)).slice(2), ["[Slice]", "CPUWeight=100", "TasksMax=512", "MemoryMax=1000M", "MemorySwapMax=500M"]);
    const answer = await ask({ op: "space-limits", limits: { [id]: { memoryMb: 500, diskMb: 5000 }, main: { memoryMb: 2000, diskMb: 100 } } });
    assert.deepEqual([answer.ok, answer.calls], [true, ["systemctl daemon-reload"]], answer.error);
    assert.ok(lines(slice(id)).includes("MemoryMax=500M") && lines(slice(id)).includes("MemorySwapMax=250M"));
    assert.ok(lines(slice("main")).includes("MemoryMax=2000M") && lines(slice("main")).includes("MemorySwapMax=1000M"));
    assert.equal((await ask({ op: "space-limits", limits: { main: null } })).ok, true);
    assert.ok(!read(slice("main")).includes("Memory"));
    assert.ok(lines(slice(id)).includes("MemoryMax=500M"), "the other space keeps its limits");
  });

  it("main has no limit of processes while it is the only space and has no limits", async () => {
    const limited = () => lines(slice("main")).includes("TasksMax=512");
    await deployed("words");
    assert.equal(limited(), false, "written by the deployment");
    await syncSpaceUnits(context().ctx);
    assert.equal(limited(), false);
    await ask({ op: "space-limits", limits: { main: LIMITS } });
    assert.equal(limited(), true);
    await ask({ op: "space-limits", limits: { main: null } });
    assert.equal(limited(), false);
    await ask({ op: "space-create", name: "Budi", limits: null });
    assert.equal(limited(), true);
  });

  it("swap that cannot be read is not given away", async () => {
    fs.rmSync(path.join(env.root, "proc", "meminfo"));
    const id = await newSpace("Budi", LIMITS);
    await syncSpaceUnits(context().ctx);
    assert.ok(lines(slice(id)).includes("MemorySwapMax=0M"));
  });

  it("a second time changes nothing, and it follows an app that moved and a space that is gone", async () => {
    const id = await newSpace("Budi");
    await deployed("toko", id, WORKER);
    await syncSpaceUnits(context().ctx);
    const units = () => fs.readdirSync(env.paths.systemdDir, { recursive: true }).map(String).sort().filter((file) => fs.statSync(path.join(env.paths.systemdDir, file)).isFile());
    const before = units().map((file) => [file, read(path.join(env.paths.systemdDir, file))]);
    await syncSpaceUnits(context().ctx);
    assert.deepEqual(units().map((file) => [file, read(path.join(env.paths.systemdDir, file))]), before);

    const { registration } = appPaths(env.paths, "toko");
    put(registration, JSON.stringify({ ...JSON.parse(read(registration)), space: "main" }));
    const file = JSON.parse(read(env.paths.spaces));
    put(env.paths.spaces, JSON.stringify({ ...file, spaces: file.spaces.filter((/** @type {any} */ s) => s.id !== id) }));
    await syncSpaceUnits(context().ctx);
    assert.ok(!fs.existsSync(slice(id)));
    for (const conf of [appSpaceFile("toko"), workerSpaceFile("toko", "antre")]) assert.match(read(conf), /^Slice=shiplite-main\.slice$/m);
  });

  it("an app whose space cannot be determined keeps its slice, and the others are done", async () => {
    const id = await newSpace("Budi", LIMITS);
    await deployed("blog", id);
    await deployed("toko", id);
    await syncSpaceUnits(context().ctx);
    const { registration } = appPaths(env.paths, "blog");
    put(registration, JSON.stringify({ ...JSON.parse(read(registration)), space: "szzzzz" }));
    fs.rmSync(appSpaceFile("toko"));
    const file = slice("sgone1");
    put(file, "[Slice]\n");
    const { ctx, logs } = context();
    await syncSpaceUnits(ctx);
    assert.match(read(appSpaceFile("blog")), new RegExp(`^Slice=shiplite-${id}\\.slice$`, "m"));
    assert.ok(fs.existsSync(appSpaceFile("toko")));
    assert.ok(fs.existsSync(file), "its slice may be the one that is not in the list");
    assert.match(logs.join("\n"), /ruang aplikasi "blog" tidak dapat ditentukan/);
  });

  it("waits for a change of the list of spaces, so an older list never overwrites newer limits", async () => {
    const release = holdLock(env.paths.spacesLock, "space");
    const { ctx } = context();
    let waited = 0;
    const id = "main";
    ctx.sys.sleep = async () => {
      waited += 1;
      if (waited === 1) assert.ok(!fs.existsSync(slice(id)));
      if (waited === 2) release();
    };
    await syncSpaceUnits(ctx);
    assert.ok(waited >= 2 && fs.existsSync(slice(id)));
  });

  it("the panel app stays outside the slices", async () => {
    await deployed("panel", undefined, { domains: [] });
    await syncSpaceUnits(context().ctx);
    assert.ok(!fs.existsSync(appSpaceFile("panel")));
    assert.ok(!execArgs(env.paths, "panel", ["node", "x.js"], false).some((arg) => arg.startsWith("--slice")));
  });

  it("shiplite space sync does the same from the terminal; other words are refused", async () => {
    const { ctx, calls } = context();
    assert.equal(await main(["space", "sync"], ctx), 0);
    assert.ok(fs.existsSync(slice("main")));
    assert.deepEqual(calls, ["systemctl daemon-reload"]);
    assert.equal(await main(["space", "apa"], context().ctx), 1);
  });
});

describe("apps in the slice of their space", () => {
  it("release, exec and workers run in the app's slice", async () => {
    const id = await newSpace("Budi", LIMITS);
    const { calls } = await deployed("toko", id, { ...WORKER, release: ["node", "dist/server.js"] });
    const release = calls.find((call) => call.startsWith("systemd-run ")) ?? "";
    assert.ok(release.split(" -- ")[0]?.split(" ").includes(`--slice=shiplite-${id}.slice`), release);
    const exec = execArgs(env.paths, "toko", ["node", "x.js"], false);
    assert.ok(exec.slice(0, exec.indexOf("--")).includes(`--slice=shiplite-${id}.slice`));
    // Written before the first start; an app joins a slice only when it starts.
    for (const file of [appSpaceFile("toko"), workerSpaceFile("toko", "antre")]) assert.match(read(file), new RegExp(`^Slice=shiplite-${id}\\.slice$`, "m"));
  });

  it("a deployment makes a missing slice, with its limits, before the app starts", async () => {
    const id = await newSpace("Budi", LIMITS);
    assert.ok(!fs.existsSync(slice(id)));
    await deployed("toko", id);
    assert.ok(lines(slice(id)).includes("MemoryMax=500M"));
  });

  it("an app whose space cannot be determined runs no command", async () => {
    await deployed("words");
    const { registration } = appPaths(env.paths, "words");
    put(registration, JSON.stringify({ ...JSON.parse(read(registration)), space: "szzzzz" }));
    assert.throws(() => execArgs(env.paths, "words", ["node", "x.js"], false), /ruang aplikasi "words" tidak dapat ditentukan/);
  });

  it("a worker that a failed deployment took away comes back in the slice", async () => {
    const id = await newSpace("Budi");
    await deployed("toko", id, WORKER);
    const { ctx } = context();
    ctx.sys.httpStatus = async () => 200;
    let failed = false;
    const { run } = ctx.sys;
    // The new version has another worker, which does not stay up.
    ctx.sys.run = (cmd, args, opts) => {
      if (cmd === "systemctl" && args[0] === "is-active" && args[1] === workerUnit("toko", "lain")) {
        failed = true;
        return { status: 3, stdout: "failed\n", stderr: "" };
      }
      return run(cmd, args, opts);
    };
    await assert.rejects(deployAgain("toko", { workers: { lain: { start: ["node", "dist/server.js"] } } }, ctx), /worker lain berhenti/);
    assert.ok(failed);
    assert.match(read(workerSpaceFile("toko", "antre")), new RegExp(`^Slice=shiplite-${id}\\.slice$`, "m"));
    assert.ok(!fs.existsSync(workerSpaceFile("toko", "lain")));
  });

  it("removing an app removes 20-space.conf", async () => {
    await deployed("words", undefined, WORKER);
    assert.ok(fs.existsSync(appSpaceFile("words")));
    await removeApp(context().ctx, "words", { purge: false });
    assert.ok(!fs.existsSync(path.dirname(appSpaceFile("words"))));
    assert.ok(!fs.existsSync(path.dirname(workerSpaceFile("words", "antre"))));
  });

  it("a manifest memory above the space's quota is a warning in the deploy log", async () => {
    const id = await newSpace("Budi", LIMITS);
    const { logs } = await deployed("toko", id, { memory: "400M", workers: { antre: { start: ["node", "dist/server.js"], memory: "128M" } } });
    const warning = logs.filter((line) => line.includes("peringatan"));
    assert.equal(warning.length, 1, logs.join("\n"));
    assert.match(String(warning[0]), /528 MB.*500 MB/);
    assert.match(logs.join("\n"), /aktif/);
    for (const [name, space] of [["blog", id], ["words", undefined]]) {
      const other = await deployed(String(name), space, { memory: space ? "500M" : "4G" });
      assert.ok(!other.logs.some((line) => line.includes("peringatan")), other.logs.join("\n"));
    }
  });
});

describe("suggestLimits", () => {
  it("1, 2 and 4 GB for 1 to 5 spaces; never below 128 MB, and says so when it does not fit", () => {
    const memory = (/** @type {number} */ memTotalMb) =>
      [1, 2, 3, 4, 5].map((spaces) => {
        const { limits, fits } = suggestLimits({ memTotalMb, diskTotalMb: 40_000, spaces });
        return [limits.memoryMb, fits];
      });
    assert.deepEqual(memory(1000), [[450, true], [225, true], [150, true], [128, false], [128, false]]);
    assert.deepEqual(memory(2000), [[1450, true], [725, true], [483, true], [362, true], [290, true]]);
    assert.deepEqual(memory(4000), [[3450, true], [1725, true], [1150, true], [862, true], [690, true]]);
    assert.deepEqual(memory(500)[0], [128, false]);
    assert.deepEqual([1, 3].map((spaces) => suggestLimits({ memTotalMb: 2000, diskTotalMb: 40_000, spaces }).limits.diskMb), [32_000, 10_666]);
  });
});

describe("readSpaceUsage", () => {
  /** @param {string} id @param {{ current: number, cache: number, cpu: number }} use */
  function running(id, { current, cache, cpu }) {
    const dir = path.join(env.root, "sys", "fs", "cgroup", "shiplite.slice", `shiplite-${id}.slice`);
    put(path.join(dir, "memory.current"), `${current * 1024 ** 2}\n`);
    put(path.join(dir, "memory.stat"), `anon 5\ninactive_file ${cache * 1024 ** 2}\nactive_file 7\n`);
    put(path.join(dir, "cpu.stat"), `usage_usec ${cpu}\nuser_usec 1\n`);
  }

  it("an app or worker started before the update is listed in pendingRestart until it is restarted; the worker's 20-space.conf also carries isolationLines", async () => {
    const id = await newSpace("Budi");
    for (const name of ["blog", "toko", "words"]) await deployed(name, name === "words" ? undefined : id, WORKER);
    await deployed("panel", undefined, { domains: [] });
    // As 0.5 left them.
    for (const name of ["blog", "toko", "words"]) for (const file of [appSpaceFile(name), workerSpaceFile(name, "antre")]) fs.rmSync(file);
    await syncSpaceUnits(context().ctx);
    const conf = lines(workerSpaceFile("toko", "antre"));
    const { dir } = appPaths(env.paths, "toko");
    for (const line of ["ProtectProc=invisible", `TemporaryFileSystem=${env.paths.apps}:ro`, `BindReadOnlyPaths=${dir}`]) assert.ok(conf.includes(line), conf.join("\n"));

    const old = (/** @type {string} */ unit) => `/system.slice/system-app.slice/${unit}`;
    const joined = (/** @type {string} */ unit, space = id) => `/shiplite.slice/shiplite-${space}.slice/${unit}`;
    const [toko, blog, words] = ["toko", "blog", "words"].map((name) => `app@${name}.service`);
    const tokoWorker = workerUnit("toko", "antre");
    groups = { [String(toko)]: old("t"), [tokoWorker]: old("tw"), [String(blog)]: joined("b"), "app@panel.service": old("p") };
    const pending = () => readSpaceUsage(context().ctx).map(({ space, pendingRestart }) => [space, pendingRestart]);
    // words does not run: it joins when it starts. The panel never joins.
    assert.deepEqual(pending(), [["main", []], [id, ["toko"]]]);
    groups[String(toko)] = joined("t");
    assert.deepEqual(pending()[1], [id, ["toko"]], "its worker still runs outside");
    groups[tokoWorker] = joined("tw");
    assert.deepEqual(pending()[1], [id, []]);
    // Moved from another space, and not started again since.
    groups[String(words)] = joined("w");
    assert.deepEqual(pending()[0], ["main", ["words"]]);
  });

  it("an app that started in the slice but before the isolation is listed too", async () => {
    for (const name of ["blog", "toko"]) await deployed(name);
    const unit = (/** @type {string} */ name) => `app@${name}.service`;
    for (const name of ["blog", "toko"]) groups[unit(name)] = `/shiplite.slice/shiplite-main.slice/${unit(name)}`;
    pids = { [unit("blog")]: 11, [unit("toko")]: 12 };
    const mounts = (/** @type {number} */ pid, /** @type {string[]} */ points) =>
      put(path.join(env.root, "proc", String(pid), "mountinfo"), points.map((point) => `25 1 8:1 / ${point} rw,relatime - ext4 /dev/sda1 rw\n`).join(""));
    mounts(11, ["/", `${env.paths.apps}/blog/shared`]);
    mounts(12, ["/", env.paths.apps, `${env.paths.apps}/toko`]);
    assert.deepEqual(readSpaceUsage(context().ctx)[0]?.pendingRestart, ["blog"]);
  });

  it("systemd that does not answer is an error, not a space where nothing is pending", async () => {
    await deployed("words");
    systemdAnswers = false;
    const answer = await ask({ op: "space-usage" }, ["main"]);
    assert.deepEqual([answer.ok, answer.error], [false, "pemakaian tidak dapat dibaca: systemd tidak menjawab; coba lagi nanti"]);
  });

  it("RAM without the file cache the kernel can drop, CPU, disk and limits; nothing running or measured = null", async () => {
    const id = await newSpace("Budi", LIMITS);
    running(id, { current: 480, cache: 180, cpu: 1234 });
    const { ctx } = context();
    assert.deepEqual(readSpaceUsage(ctx), [
      { space: "main", memoryMb: null, cpuUsec: null, diskMb: null, diskAt: null, limits: null, pendingRestart: [] },
      { space: id, memoryMb: 300, cpuUsec: 1234, diskMb: null, diskAt: null, limits: LIMITS, pendingRestart: [] },
    ]);
    await measureDisk(ctx, id);
    const [, budi] = readSpaceUsage(ctx);
    assert.equal(budi?.diskMb, 0, "no apps");
    assert.match(String(budi?.diskAt), /^2026-/);
  });

  it("space-usage: only the caller's spaces, and '*' = all", async () => {
    const [budi, sari] = [await newSpace("Budi"), await newSpace("Sari")];
    const spaces = async (/** @type {unknown} */ asked) => (await ask({ op: "space-usage" }, asked)).data.map((/** @type {any} */ u) => u.space);
    assert.deepEqual(await spaces([budi]), [budi]);
    assert.deepEqual(await spaces(["main", "panel", sari]), ["main", sari]);
    assert.deepEqual(await spaces([]), []);
    assert.deepEqual(await spaces("*"), ["main", budi, sari]);
  });
});

describe("space-list", () => {
  it("main's entry also has the server's totals and a proposal for one space more; the others do not", async () => {
    await newSpace("Budi");
    const { data } = await ask({ op: "space-list" });
    const [main, budi] = data;
    assert.deepEqual(data.map((/** @type {any} */ space) => Array.isArray(space.apps)), [true, true]);
    assert.deepEqual([main.server.memoryMb, main.server.reservedMemoryMb], [2000, 550]);
    assert.ok(Number.isSafeInteger(main.server.diskMb) && main.server.diskMb > 0);
    // Two spaces now, so a third of what is left.
    assert.deepEqual(main.suggested, { memoryMb: 483, diskMb: Math.floor((main.server.diskMb * 0.8) / 3) });
    assert.ok(!("server" in budi) && !("suggested" in budi));
  });

  it("without readable totals there is no proposal, and the list still works", async () => {
    fs.rmSync(path.join(env.root, "proc", "meminfo"));
    const [main] = (await ask({ op: "space-list" })).data;
    assert.deepEqual([main.id, main.server, main.suggested], ["main", null, null]);
  });
});

describe("space-create, space-update and space-limits", () => {
  it("create and rename answer with the space, and its slice exists at once", async () => {
    const made = await ask({ op: "space-create", name: "Budi", limits: LIMITS, actor: "sopan" });
    assert.equal(made.ok, true, made.error);
    assert.deepEqual([made.data.name, made.data.limits, made.data.frozen], ["Budi", LIMITS, false]);
    assert.ok(lines(slice(made.data.id)).includes("MemoryMax=500M"));
    assert.match(made.logs.join("\n"), new RegExp(`space-create ${made.data.id}.* oleh sopan`));
    const renamed = await ask({ op: "space-update", space: made.data.id, name: "Budi S" });
    assert.deepEqual([renamed.data.id, renamed.data.name, renamed.data.limits], [made.data.id, "Budi S", LIMITS]);
    assert.equal((await ask({ op: "space-create", name: "Sari" })).data.limits, null);
  });

  it("a space whose slice cannot be made now is still answered with, and the next night makes it", async () => {
    systemdAnswers = false;
    const made = await ask({ op: "space-create", name: "Budi", limits: LIMITS });
    assert.deepEqual([made.ok, made.data.name], [true, "Budi"]);
    assert.match(made.logs.join("\n"), /! Batas RAM dan CPU ruang belum terpasang: [^]*not connected/);
    assert.equal((await ask({ op: "space-update", space: made.data.id, name: "Budi S" })).data.name, "Budi S");
    // Limits can be sent again, so there the failure is the answer.
    assert.equal((await ask({ op: "space-limits", limits: { [made.data.id]: LIMITS } })).ok, false);
    fs.rmSync(slice(made.data.id));
    const night = context();
    assert.equal(await backupAllSpaces(night.ctx, { waitMs: 0 }), true, "a failure is only logged");
    assert.match(night.logs.join("\n"), /! Batas RAM dan CPU ruang belum terpasang/);
    systemdAnswers = true;
    fs.rmSync(slice(made.data.id));
    const { ctx, calls } = context();
    assert.equal(await backupAllSpaces(ctx, { waitMs: 0 }), true);
    assert.ok(lines(slice(made.data.id)).includes("MemoryMax=500M") && calls.includes("systemctl daemon-reload"));
  });

  it("limits: from 128 MB RAM and 100 MB disk to what the server has", async () => {
    const id = await newSpace("Budi");
    const { server } = (await ask({ op: "space-list" })).data[0];
    const set = async (/** @type {number} */ memoryMb, /** @type {number} */ diskMb) => {
      const { ok, error } = await ask({ op: "space-limits", limits: { [id]: { memoryMb, diskMb } } });
      return ok ? "ok" : error;
    };
    const most = [server.memoryMb, server.diskMb];
    assert.equal(await set(128, 100), "ok");
    assert.equal(await set(most[0], most[1]), "ok");
    assert.equal(await set(127, 100), `jatah RAM harus 128 sampai ${most[0]} MB`);
    assert.equal(await set(most[0] + 1, 100), `jatah RAM harus 128 sampai ${most[0]} MB`);
    assert.equal(await set(128, 99), `jatah disk harus 100 sampai ${most[1]} MB`);
    assert.equal(await set(128, most[1] + 1), `jatah disk harus 100 sampai ${most[1]} MB`);
    assert.match(String((await ask({ op: "space-create", name: "Sari", limits: { memoryMb: 1, diskMb: 100 } })).error), /jatah RAM/);
    fs.rmSync(path.join(env.root, "proc", "meminfo"));
    assert.equal(await set(100_000_001, 100), "jatah RAM harus 128 sampai 100000000 MB");
    // Limits from when the server was larger do not make the list unreadable.
    const file = JSON.parse(read(env.paths.spaces));
    file.spaces[1].limits = { memoryMb: 9_000_000_000, diskMb: 1 };
    put(env.paths.spaces, JSON.stringify(file));
    assert.equal(readSpaces(env.paths)[1]?.limits?.diskMb, 1);
  });

  it("only for the server; bad input changes nothing, not even the valid part", async () => {
    const id = await newSpace("Budi", LIMITS);
    const before = read(env.paths.spaces);
    const good = { memoryMb: 200, diskMb: 200 };
    /** @type {Record<string, unknown>[]} */
    const bad = [
      ...[undefined, null, [], "x", {}].map((limits) => ({ op: "space-limits", limits })),
      ...[{ memoryMb: 0, diskMb: 1 }, { memoryMb: 1.5, diskMb: 1 }, { memoryMb: "5", diskMb: 1 }, { memoryMb: 5 }, { memoryMb: -1, diskMb: 1 }, [], 5, "x"].map((value) => ({
        op: "space-limits",
        limits: { main: good, [id]: value },
      })),
      ...["szzzzz", "panel", "__proto__x", "../x"].map((unknown) => ({ op: "space-limits", limits: { main: good, [unknown]: good } })),
      { op: "space-create", name: "Sari", limits: { memoryMb: 0, diskMb: 1 } },
      { op: "space-create", limits: null },
      { op: "space-create", name: "budi", limits: null },
      { op: "space-update", space: id },
      { op: "space-update", space: "szzzzz", name: "Sari" },
      { op: "space-update", name: "Sari" },
    ];
    for (const request of bad) {
      const answer = await ask(request);
      assert.equal(answer.ok, false, JSON.stringify(request));
      assert.notEqual(answer.error, "kesalahan internal agent", JSON.stringify(request));
      assert.deepEqual([read(env.paths.spaces), answer.calls], [before, []], JSON.stringify(request));
    }
    // Valid requests, but from a member.
    for (const request of [{ op: "space-create", name: "Sari", limits: good }, { op: "space-update", name: "Sari", space: id }, { op: "space-limits", limits: { [id]: good } }]) {
      const answer = await ask(request, [id]);
      assert.deepEqual([answer.ok, read(env.paths.spaces)], [false, before], request.op);
      assert.match(String(answer.error), /hanya untuk pengelola server/);
    }
  });
});

/** Connects a storage. @param {string} id */
function storage(id) {
  const { publicKey } = generateBackupKeys();
  const access = { endpoint: "https://s3.example.com", bucket: "contoh", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "x".repeat(20), region: "auto" };
  writeBackupConfig(inSpace({ paths: env.paths }, id).paths, { ...access, publicKey, includeEnv: true, retention: DEFAULT_RETENTION });
}

describe("disk quota", () => {
  it("measureDisk: every folder of the space, also what removed apps left, at low priority", async () => {
    const id = await newSpace("Budi");
    for (const name of ["blog", "toko"]) createAppAccount(context().ctx, name, { space: id });
    createAppAccount(context().ctx, "words");
    createAppAccount(context().ctx, "panel");
    await removeApp(context().ctx, "blog", { purge: false });
    const { ctx, calls } = context();
    duMb = 1200;
    await measureDisk(ctx, id);
    assert.deepEqual(measured, ["blog", "toko"].map((name) => path.join(env.paths.apps, name)));
    assert.match(calls.join("\n"), /^nice -n 19 ionice -c 3 du /);
    assert.equal(readSpaceUsage(ctx)[1]?.diskMb, 1200);
    await measureDisk(ctx, "main");
    assert.deepEqual(measured, [path.join(env.paths.apps, "words")], "the panel's data is not the space's");
    await assert.rejects(measureDisk(ctx, "szzzzz"), /ruang tidak ditemukan/);
  });

  it("a space that is removed while it is measured leaves nothing behind", async () => {
    const id = await newSpace("Budi");
    const { ctx } = context();
    createAppAccount(ctx, "toko", { space: id });
    const list = JSON.parse(read(env.paths.spaces));
    const run = (/** @type {Parameters<typeof ctx.sys.run>} */ ...[cmd, args, opts]) => {
      if (args.includes("du")) {
        fs.writeFileSync(env.paths.spaces, JSON.stringify({ ...list, spaces: list.spaces.filter((/** @type {any} */ space) => space.id !== id) }));
        fs.rmSync(path.join(env.paths.spacesState, id), { recursive: true, force: true });
      }
      return ctx.sys.run(cmd, args, opts);
    };
    await assert.rejects(measureDisk({ ...ctx, sys: { ...ctx.sys, run } }, id), /ruang tidak ditemukan/);
    assert.equal(fs.existsSync(path.join(env.paths.spacesState, id)), false);
  });

  it("databases made here count, with those before; while their server is down the last known size does", async () => {
    const id = await newSpace("Budi", LIMITS);
    createAppAccount(context().ctx, "toko", { space: id });
    const connection = (/** @type {string} */ user) => ({ engine: /** @type {const} */ ("postgres"), host: "127.0.0.1", port: 5432, database: `db_${user.at(-1)}`, user, password: "sandi", tls: /** @type {const} */ ("off"), ca: null, options: "" });
    const [now, before, making, outside] = ["u_aaaaaaaaaaa1", "u_aaaaaaaaaaa2", "u_aaaaaaaaaaa3", "u_aaaaaaaaaaa4"].map(connection);
    /** @type {import("../lib/databases.js").Database} */
    const record = { id: "dtoko0001", name: "toko", origin: "created", connection: /** @type {any} */ (now), backup: true, connectionLimit: 15, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [{ connection: /** @type {any} */ (before), until: "2027-01-01T00:00:00.000Z" }], pending: null };
    const list = [record, { ...record, id: "dluar0001", name: "luar", origin: /** @type {const} */ ("connected"), connection: /** @type {any} */ (outside), previous: [] }];
    /** Users that the server tells the size of. @type {string[]} */
    let known = [];
    let mb = 100;
    /** @type {string[]} */
    const asked = [];
    const measure = async () => {
      const { ctx, logs } = context();
      const run = (/** @type {Parameters<typeof ctx.sys.run>} */ ...[cmd, args, opts]) => {
        const sql = /** @type {any} */ (opts)?.input ?? "";
        if (cmd !== "runuser") return ctx.sys.run(cmd, args, opts);
        asked.push(sql);
        return known.length === 0 ? { status: 2, stdout: "", stderr: "refused" } : { status: 0, stdout: known.filter((user) => sql.includes(user)).map((user) => `${user}|${mb * 1024 ** 2}|0|0\n`).join(""), stderr: "" };
      };
      await measureDisk({ ...ctx, sys: { ...ctx.sys, run } }, id);
      return [readSpaceUsage(context().ctx)[1]?.diskMb, logs.length];
    };
    assert.deepEqual(await measure(), [10, 0]);
    await updateDatabases(inSpace(context().ctx, id), () => list.slice(1));
    assert.deepEqual([await measure(), asked], [[10, 0], []], "nobody is asked about a database of somebody else");
    await updateDatabases(inSpace(context().ctx, id), () => list);
    known = ["u_aaaaaaaaaaa1", "u_aaaaaaaaaaa2", "u_aaaaaaaaaaa4"];
    assert.deepEqual(await measure(), [210, 0]);
    known = [];
    duMb = 20;
    assert.deepEqual(await measure(), [220, 1]);
    known = ["u_aaaaaaaaaaa1"];
    assert.deepEqual(await measure(), [220, 1]);
    // It goes down for what is gone, also while another size is unknown.
    mb = 40;
    assert.deepEqual(await measure(), [160, 1]);
    mb = 100;
    // One that is being filled counts as far as it is there.
    await updateDatabases(inSpace(context().ctx, id), () => [{ ...record, switching: { .../** @type {any} */ (making), kind: "restore", maker: null } }, .../** @type {any[]} */ (list.slice(1))]);
    known = ["u_aaaaaaaaaaa1", "u_aaaaaaaaaaa2"];
    assert.deepEqual(await measure(), [220, 0]);
    known.push("u_aaaaaaaaaaa3");
    assert.deepEqual(await measure(), [320, 0]);
    fs.writeFileSync(inSpace(context().ctx, id).paths.databases, "{rusak");
    assert.deepEqual(await measure(), [320, 1]);
    known = [];
    duMb = 700;
    await measure();
    assert.throws(() => checkDiskQuota(context().ctx, id), /1000 MB[^]*database yang tidak dipakai lagi/);
  });

  it("a failed measurement keeps the last one", async () => {
    const id = await newSpace("Budi");
    createAppAccount(context().ctx, "toko", { space: id });
    await measureDisk(context().ctx, id);
    duMb = null;
    await assert.rejects(measureDisk(context().ctx, id));
    assert.equal(readSpaceUsage(context().ctx)[1]?.diskMb, 10);
  });

  it("checkDiskQuota: from 100%, and not without limits or a measurement", async () => {
    const id = await newSpace("Budi", LIMITS);
    createAppAccount(context().ctx, "toko", { space: id });
    const { ctx } = context();
    checkDiskQuota(ctx, id);
    duMb = 999;
    await measureDisk(ctx, id);
    checkDiskQuota(ctx, id);
    duMb = 1000;
    await measureDisk(ctx, id);
    assert.throws(() => checkDiskQuota(ctx, id), (/** @type {unknown} */ e) => e instanceof DeployError && /1000 MB/.test(e.message));
    await updateSpace(ctx, id, { limits: null });
    checkDiskQuota(ctx, id);
    checkDiskQuota(ctx, "panel");
  });

  it("deploy, restore and register are refused from 100% disk with used and allowed size; rollback and restart are not", async () => {
    const id = await newSpace("Budi", LIMITS);
    await deployed("toko", id);
    await deployAgain("toko");
    await deployed("words");
    storage(id);
    duMb = 1200;
    const { ctx } = context();
    await measureDisk(ctx, id);
    const releases = fs.readdirSync(appPaths(env.paths, "toko").releases);
    await assert.rejects(deployAgain("toko"), FULL);
    assert.deepEqual(fs.readdirSync(appPaths(env.paths, "toko").releases), releases);
    const s3 = () => /** @type {any} */ ({ listObjects: () => assert.fail("the storage is not asked") });
    await assert.rejects(restoreAndStart({ ...ctx, s3 }, "toko", "latest", { fileKey: Buffer.alloc(32) }, { withEnv: false }), FULL);
    await assert.rejects(registerApp(ctx, "baru", { space: id }), FULL);
    assert.ok(!fs.existsSync(appPaths(env.paths, "baru").dir));

    await registerApp(ctx, "toko", { rotateKey: true, space: id });
    await restartApp({ ...ctx, name: "toko" });
    await rollback({ ...ctx, name: "toko" });
    // Another space is not affected.
    await deployAgain("words");
    await registerApp(ctx, "lain", {});
  });

  it("files added since the last measurement count too; without limits nothing is measured first", async () => {
    const id = await newSpace("Budi", LIMITS);
    await deployed("toko", id);
    duMb = 1200;
    await assert.rejects(deployAgain("toko"), FULL);
    await updateSpace(context().ctx, id, { limits: null });
    const { ctx, calls } = context();
    await deployAgain("toko", {}, ctx);
    assert.equal(calls.filter((call) => call.startsWith("nice ")).length, 0);
  });

  it("a refused new app says how old the measurement is and starts a new one outside the request", async () => {
    const id = await newSpace("Budi", LIMITS);
    createAppAccount(context().ctx, "toko", { space: id });
    duMb = 1200;
    const before = context().ctx;
    await measureDisk({ ...before, sys: { ...before.sys, now: () => new Date(Date.parse("2026-11-24T10:00:00Z") - 3 * 3600_000) } }, id);
    duMb = 300;
    const refused = await ask({ op: "app-register", name: "baru" }, [id]);
    assert.match(String(refused.error), /1200 MB dari jatah 1000 MB \(diukur 3 jam yang lalu\).*sedang diukur ulang; coba lagi sebentar lagi/);
    assert.ok(!refused.calls.some((call) => call.startsWith("nice ")), "not in the request");
    assert.deepEqual(refused.calls.filter((call) => call.startsWith("systemd-run ")), [
      `systemd-run --quiet --collect --unit=shiplite-measure-${id} -- /usr/local/bin/shiplite space measure ${id}`,
    ]);
    // The unit of an earlier refusal still runs; and one that cannot start is not promised.
    for (const [stderr, promised] of /** @type {const} */ ([["Unit shiplite-measure-x.service was already loaded or has a fragment file.", true], ["Access denied", false]])) {
      const { sys } = fakeSystem({ runHook: (cmd) => (cmd === "systemd-run" ? { status: 1, stdout: "", stderr } : undefined) });
      const message = (/** @type {unknown} */ error) => error instanceof DeployError && /1200 MB/.test(error.message) && /diukur ulang/.test(error.message) === promised;
      assert.throws(() => checkDiskQuota({ paths: env.paths, sys }, id), message, stderr);
    }
    // What that unit runs.
    assert.equal(await main(["space", "measure", id], context().ctx), 0);
    assert.equal((await ask({ op: "app-register", name: "baru" }, [id])).ok, true);
    assert.equal(await main(["space", "measure"], context().ctx), 1);
    assert.equal(await main(["space", "measure", "szzzzz"], context().ctx), 1);
  });

  it("room made since the last measurement counts for a deployment and, after a removal, for a new app", async () => {
    const id = await newSpace("Budi", LIMITS);
    for (const name of ["blog", "toko"]) await deployed(name, id);
    duMb = 1200;
    await measureDisk(context().ctx, id);
    duMb = 300;
    await deployAgain("toko");
    duMb = 1200;
    await measureDisk(context().ctx, id);
    await assert.rejects(registerApp(context().ctx, "baru", { space: id }), FULL);
    duMb = 300;
    await removeApp(context().ctx, "blog", { purge: true });
    await registerApp(context().ctx, "baru", { space: id });
  });

  it("measured after every deployment and every night; a failure does not fail either", async () => {
    const id = await newSpace("Budi");
    duMb = 77;
    // In a unit of its own: whoever deploys does not wait for it.
    const first = context();
    await deployed("toko", id);
    await deployAgain("toko", {}, first.ctx);
    const measuring = `systemd-run --quiet --collect --unit=shiplite-measure-${id} -- /usr/local/bin/shiplite space measure ${id}`;
    assert.deepEqual(first.calls.filter((call) => call.includes("measure") || call.startsWith("nice ")), [measuring]);
    assert.ok(first.logs.some((line) => line.includes("aktif")));
    assert.equal(await main(["space", "measure", id], context().ctx), 0);
    assert.equal(readSpaceUsage(context().ctx)[1]?.diskMb, 77);
    // It cannot start, or cannot be asked: the deployment is done all the same.
    for (const refuse of [() => ({ status: 1, stdout: "", stderr: "Access denied" }), () => { throw new Error("spawn EAGAIN"); }]) {
      const { ctx, logs } = context();
      const run = (/** @type {Parameters<typeof ctx.sys.run>} */ ...[cmd, args, opts]) => (cmd === "systemd-run" ? refuse() : ctx.sys.run(cmd, args, opts));
      await deployAgain("toko", {}, { ...ctx, sys: { ...ctx.sys, run } });
      assert.match(logs.join("\n"), /! Pemakaian disk tidak dapat diukur/);
    }
    duMb = 88;
    assert.equal(await backupAllSpaces(context().ctx, { waitMs: 0 }), true);
    assert.deepEqual(readSpaceUsage(context().ctx).map((usage) => usage.diskMb), [0, 88]);
    duMb = null;
    const { ctx, logs } = context();
    assert.equal(await backupAllSpaces(ctx, { waitMs: 0 }), true);
    assert.match(logs.join("\n"), /! Pemakaian disk tidak dapat diukur/);
    assert.equal(readSpaces(env.paths).length, 2);
  });
});

describe("syncSpaceUnits: release folders and user managers", () => {
  const realUid = process.getuid;
  afterEach(() => {
    process.getuid = realUid;
  });
  /** @param {() => Promise<unknown>} fn */
  const asRoot = async (fn) => {
    process.getuid = () => 0;
    try {
      return await fn();
    } finally {
      process.getuid = realUid;
    }
  };
  const relMode = (/** @type {string} */ name) => fs.statSync(appPaths(env.paths, name).releases).mode & 0o777;
  const staticManifest = (/** @type {string} */ name) => ({ name, type: "static", domains: [`${name}.example.com`], package: ["index.html"], root: "." });
  const ship = (
    /** @type {string} */ name,
    /** @type {string} */ sha,
    /** @type {Record<string, unknown>} */ manifest,
    /** @type {Record<string, string>} */ files,
    fake = fakeSystem(),
  ) => deploy({ paths: env.paths, sys: fake.sys, name, sha, archive: makeArchive(env.root, manifest, files), healthTimeoutMs: 5_000, stableMs: 0 });

  it("readSpaceUsage does not ask systemd for the service of a static site, which it has none of", async () => {
    for (const name of ["situs", "blog"]) createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, name);
    await ship("situs", "a".repeat(40), staticManifest("situs"), { "index.html": "x" });
    const asked = () => {
      const { ctx, calls } = context();
      readSpaceUsage(ctx);
      return calls.filter((line) => line.startsWith("systemctl show")).flatMap((line) => line.split(" ").filter((word) => word.endsWith(".service")));
    };
    assert.deepEqual(asked(), ["app@blog.service"]);
    fs.rmSync(path.join(appPaths(env.paths, "situs").current, "deploy.json"));
    assert.deepEqual(asked(), ["app@blog.service", "app@situs.service"], "it may be a service");
  });

  it("servesFiles: true for a static site, false for a service and before the first deployment", async () => {
    createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, "app");
    const app = appPaths(env.paths, "app");
    assert.equal(servesFiles(app), false, "not deployed");
    await ship("app", "a".repeat(40), staticManifest("app"), { "index.html": "x" });
    assert.equal(servesFiles(app), true, "static");
    await ship("app", "b".repeat(40), nodeManifest("app"), NODE_FILES);
    assert.equal(servesFiles(app), false, "service");
  });

  it("a live static site with an unreadable deploy.json stays open to Caddy", async () => {
    createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, "situs");
    await ship("situs", "a".repeat(40), staticManifest("situs"), { "index.html": "x" });
    const app = appPaths(env.paths, "situs");
    assert.equal(relMode("situs"), 0o755);
    fs.writeFileSync(path.join(app.current, "deploy.json"), "{rusak");
    await asRoot(() => syncSpaceUnits({ paths: env.paths, sys: fakeSystem().sys }));
    assert.equal(relMode("situs"), 0o755);
  });

  it("a failed chown of one app does not stop the others, the clean-up of old slices, or the reload", async () => {
    for (const n of ["aaa", "bbb", "ccc"]) {
      createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, n);
      fs.chmodSync(appPaths(env.paths, n).releases, 0o755); // the rights of 0.5
    }
    const oldSlice = path.join(env.paths.systemdDir, "shiplite-sgone1.slice");
    put(oldSlice, "[Slice]\n");
    const hook = (/** @type {string} */ cmd, /** @type {string[]} */ args) =>
      cmd === "chown" && args.includes("root:app-bbb")
        ? { status: 1, stdout: "", stderr: "chown: invalid group 'app-bbb'" }
        : cmd === "id"
          ? { status: 0, stdout: "990\n", stderr: "" }
          : undefined;
    const fake = fakeSystem({ runHook: hook });
    await asRoot(() => syncSpaceUnits({ paths: env.paths, sys: fake.sys }));
    assert.equal(relMode("aaa"), 0o750);
    assert.equal(relMode("ccc"), 0o750);
    assert.equal(fs.existsSync(oldSlice), false, "the slice of a removed space is cleaned up");
    assert.ok(fake.calls.includes("systemctl daemon-reload"));
    assert.ok(fake.logs.some((line) => line.includes("bbb")));
  });

  it("a failed mask of the user manager does not stop the sync", async () => {
    for (const n of ["aaa", "bbb", "ccc"]) {
      createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, n);
      fs.chmodSync(appPaths(env.paths, n).releases, 0o755);
    }
    const hook = (/** @type {string} */ cmd, /** @type {string[]} */ args) =>
      cmd === "systemctl" && args[0] === "mask"
        ? { status: 1, stdout: "", stderr: "Failed to mask unit" }
        : cmd === "id"
          ? { status: 0, stdout: "990\n", stderr: "" }
          : undefined;
    const fake = fakeSystem({ runHook: hook });
    await asRoot(() => syncSpaceUnits({ paths: env.paths, sys: fake.sys }));
    assert.equal(relMode("aaa"), 0o750);
    assert.equal(relMode("ccc"), 0o750);
    assert.ok(fake.calls.includes("systemctl daemon-reload"));
    assert.ok(fake.logs.some((line) => line.includes("bbb")));
  });
});

describe("maskUserManager", () => {
  it("masks the unit once: a unit that is already a link to /dev/null is left alone", () => {
    const hook = (/** @type {string} */ cmd) => (cmd === "id" ? { status: 0, stdout: "991\n", stderr: "" } : undefined);
    fs.mkdirSync(env.paths.systemdDir, { recursive: true });
    const first = fakeSystem({ runHook: hook });
    maskUserManager(first.sys, env.paths, "app-x");
    assert.ok(first.calls.includes("systemctl mask user@991.service"));
    fs.symlinkSync("/dev/null", path.join(env.paths.systemdDir, "user@991.service"));
    const again = fakeSystem({ runHook: hook });
    maskUserManager(again.sys, env.paths, "app-x");
    assert.ok(!again.calls.some((c) => c.startsWith("systemctl mask")));
  });
});
