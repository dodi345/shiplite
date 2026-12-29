// @ts-check
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { withAppLock } from "../lib/deploy.js";
import { DeployError } from "../lib/errors.js";
import { updateAuthorizedKeys } from "../lib/keys.js";
import { LockBusyError, withLock } from "../lib/lock.js";
import { appPaths } from "../lib/registry.js";
import { createTestEnv, fakeSystem, holdLock } from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {string} */
let file;
beforeEach(() => {
  env = createTestEnv();
  file = path.join(env.root, "uji.lock");
});
afterEach(() => {
  mock.restoreAll();
  env.cleanup();
});

/**
 * Opsi withLock dengan sleep palsu yang dihitung.
 * @param {number} waitMs
 * @param {(count: number) => void} [onSleep]
 */
function options(waitMs, onSleep) {
  const { sys } = fakeSystem();
  /** @type {number[]} */
  const slept = [];
  sys.sleep = async (ms) => {
    slept.push(ms);
    onSleep?.(slept.length);
  };
  return { sys, slept, waitMs, busy: (/** @type {string} */ holder) => `sibuk: ${holder}` };
}

/** Pid proses yang sudah selesai. */
const deadPid = () => /** @type {number} */ (spawnSync("true").pid);
/** Sisa berkas di samping kunci (berkas sementara, hasil ambil alih). */
const leftovers = () => fs.readdirSync(env.root).filter((name) => name.startsWith("uji.lock"));

describe("withLock", () => {
  it("yang kedua menunggu sampai yang pertama selesai", async () => {
    /** @type {string[]} */
    const order = [];
    /** @type {() => void} */
    let finish = () => {};
    const gate = new Promise((resolve) => {
      finish = () => resolve(undefined);
    });
    const a = withLock(file, "restart", options(0), async () => {
      order.push("a mulai");
      await gate;
      order.push("a selesai");
      return "hasil a";
    });
    const waiting = options(60_000, (count) => {
      if (count === 3) finish();
    });
    const b = withLock(file, "env", waiting, async () => {
      order.push("b");
    });
    assert.equal(await a, "hasil a");
    await b;
    assert.deepEqual(order, ["a mulai", "a selesai", "b"]);
    assert.ok(waiting.slept.length >= 3 && waiting.slept.every((ms) => ms === 500), waiting.slept.join());
    assert.deepEqual(leftovers(), []);
  });

  it("waitMs habis → LockBusyError dengan holder; fn tidak pernah dipanggil", async () => {
    const free = holdLock(file, "restore");
    const fn = mock.fn(async () => {});
    for (const [waitMs, sleeps] of /** @type {[number, number][]} */ ([[2_000, 4], [0, 0]])) {
      const opts = options(waitMs);
      await assert.rejects(
        withLock(file, "restart", opts, fn),
        (e) => e instanceof LockBusyError && e instanceof DeployError && e.holder === "restore" && e.message === "sibuk: restore",
      );
      assert.equal(opts.slept.length, sleeps);
    }
    assert.equal(fn.mock.callCount(), 0);
    assert.deepEqual(leftovers(), ["uji.lock"], "kunci pemegang tidak disentuh");
    free();
  });

  it("rejectKinds langsung ditolak tanpa sleep", async () => {
    const opts = options(600_000);
    // Berkas 0.3 berisi pid saja = deploy.
    for (const content of [null, String(process.pid)]) {
      const free = holdLock(file, "deploy");
      if (content !== null) fs.writeFileSync(file, content);
      await assert.rejects(
        withLock(file, "rollback", { ...opts, rejectKinds: ["deploy", "rollback"] }, async () => {}),
        (e) => e instanceof LockBusyError && e.holder === "deploy",
      );
      free();
    }
    assert.deepEqual(opts.slept, []);
  });

  it("berkas kunci dari pid mati, atau pid sama dengan start berbeda, diambil alih", async () => {
    for (const content of [
      JSON.stringify({ pid: deadPid(), start: 1, kind: "deploy" }),
      JSON.stringify({ pid: process.pid, start: 1, kind: "deploy" }),
      String(deadPid()),
      "",
    ]) {
      fs.writeFileSync(file, content);
      const opts = options(0);
      const kind = await withLock(file, "env", opts, async () => JSON.parse(fs.readFileSync(file, "utf8")).kind);
      assert.equal(kind, "env", `isi: ${content}`);
      assert.deepEqual(opts.slept, []);
      assert.deepEqual(leftovers(), []);
    }
  });

  it("dua penunggu yang sama-sama melihat sisa proses mati tidak masuk bersamaan", async () => {
    fs.writeFileSync(file, JSON.stringify({ pid: deadPid(), start: 1, kind: "deploy" }));
    let inside = 0;
    let most = 0;
    /** @type {string[]} */
    const entered = [];
    /** @param {string} who */
    const body = (who) => async () => {
      entered.push(who);
      inside += 1;
      most = Math.max(most, inside);
      await new Promise((resolve) => setImmediate(resolve));
      inside -= 1;
    };
    // B menyalip tepat setelah A memutuskan kuncinya basi, sebelum A menyentuh berkas apa pun.
    const link = fs.linkSync;
    /** @type {Promise<void> | undefined} */
    let b;
    let overtaken = false;
    mock.method(fs, "linkSync", (/** @type {fs.PathLike} */ from, /** @type {fs.PathLike} */ to) => {
      if (!overtaken) {
        overtaken = true;
        b = withLock(file, "restart", options(60_000), body("b"));
      }
      return link(from, to);
    });
    const opts = options(60_000);
    const sleep = opts.sys.sleep;
    opts.sys.sleep = async (ms) => {
      await sleep(ms);
      await new Promise((resolve) => setImmediate(resolve));
    };
    await withLock(file, "env", opts, body("a"));
    await b;
    assert.deepEqual(entered, ["b", "a"]);
    assert.equal(most, 1);
    assert.ok(opts.slept.length > 0, "a menunggu b");
    assert.deepEqual(leftovers(), []);
  });

  it("kunci baru yang ikut terambil saat menyingkirkan sisa dikembalikan, lalu ditunggu", async () => {
    fs.writeFileSync(file, JSON.stringify({ pid: deadPid(), start: 1, kind: "deploy" }));
    const rename = fs.renameSync;
    let taken = false;
    mock.method(fs, "renameSync", (/** @type {fs.PathLike} */ from, /** @type {fs.PathLike} */ to) => {
      if (!taken) fs.writeFileSync(file, String(process.pid)); // deploy 0.3 mengambil kunci tanpa klaim
      taken = true;
      return rename(from, to);
    });
    const opts = options(60_000, (count) => {
      assert.equal(fs.readFileSync(file, "utf8"), String(process.pid));
      if (count === 2) fs.rmSync(file);
    });
    await withLock(file, "env", opts, async () => {});
    assert.equal(opts.slept.length, 2);
    assert.deepEqual(leftovers(), []);
  });

  it("klaim dari penunggu yang mati di tengah ambil alih tidak menghalangi", async () => {
    fs.writeFileSync(file, JSON.stringify({ pid: deadPid(), start: 1, kind: "deploy" }));
    const rename = fs.renameSync;
    let claim = "";
    // Ambil alih pertama gagal di tengah; klaimnya dipasang lagi atas nama proses mati.
    mock.method(fs, "renameSync", () => {
      claim = path.join(env.root, /** @type {string} */ (leftovers().find((name) => name !== "uji.lock")));
      throw new Error("mati");
    });
    await assert.rejects(withLock(file, "env", options(0), async () => {}), /mati/);
    mock.restoreAll();
    assert.equal(fs.renameSync, rename);
    fs.writeFileSync(claim, JSON.stringify({ pid: deadPid(), start: 1, kind: "env" }));
    assert.equal(await withLock(file, "env", options(0), async () => "masuk"), "masuk");
    assert.deepEqual(leftovers(), []);
  });

  it("klaim dipegang proses hidup: menunggu seperti kunci biasa, waitMs habis → LockBusyError", async () => {
    const stale = JSON.stringify({ pid: deadPid(), start: 1, kind: "deploy" });
    fs.writeFileSync(file, stale);
    const claim = `${file}.${crypto.createHash("sha256").update(stale).digest("hex").slice(0, 12)}`;
    const free = holdLock(claim, "restart");
    for (const [waitMs, sleeps] of /** @type {[number, number][]} */ ([[0, 0], [1_000, 2]])) {
      const opts = options(waitMs);
      await assert.rejects(withLock(file, "env", opts, async () => {}), (e) => e instanceof LockBusyError && e.holder === "restart");
      assert.equal(opts.slept.length, sleeps);
    }
    assert.equal(fs.readFileSync(file, "utf8"), stale);
    const opts = options(60_000, (count) => {
      if (count === 2) free();
    });
    assert.equal(await withLock(file, "env", opts, async () => "masuk"), "masuk");
    assert.equal(opts.slept.length, 2);
    assert.deepEqual(leftovers(), []);
  });

  it("berkas kunci tidak pernah terlihat kosong", async () => {
    const link = fs.linkSync;
    /** @type {any[]} */
    const seen = [];
    mock.method(fs, "linkSync", (/** @type {fs.PathLike} */ from, /** @type {fs.PathLike} */ to) => {
      link(from, to);
      seen.push(JSON.parse(fs.readFileSync(to, "utf8")));
    });
    await withLock(file, "backup", options(0), async () => {});
    assert.equal(seen.length, 1);
    assert.equal(seen[0].pid, process.pid);
    assert.equal(seen[0].kind, "backup");
    assert.ok(Number.isInteger(seen[0].start) && seen[0].start > 0);
  });

  it("yang dilepas hanya kunci milik sendiri; fn yang gagal tetap melepas kunci", async () => {
    const theirs = JSON.stringify({ pid: 1, start: 1, kind: "deploy" });
    await withLock(file, "env", options(0), async () => fs.writeFileSync(file, theirs));
    assert.equal(fs.readFileSync(file, "utf8"), theirs);
    fs.rmSync(file);
    await assert.rejects(withLock(file, "env", options(0), async () => Promise.reject(new Error("gagal"))), /^Error: gagal$/);
    assert.deepEqual(leftovers(), []);
  });
});

describe("withAppLock", () => {
  it("folder app hilang saat menunggu → DeployError 'belum terdaftar'", async () => {
    const app = appPaths(env.paths, "words");
    fs.mkdirSync(app.dir, { recursive: true });
    fs.writeFileSync(app.registration, "{}");
    holdLock(app.lock, "remove");
    const opts = options(0, () => fs.rmSync(app.dir, { recursive: true, force: true }));
    const fn = mock.fn(async () => {});
    await assert.rejects(
      withAppLock({ paths: env.paths, sys: opts.sys }, "words", "restart", 60_000, fn),
      (e) => e instanceof DeployError && e.message === 'aplikasi "words" belum terdaftar',
    );
    assert.equal(fn.mock.callCount(), 0);
    assert.equal(fs.existsSync(app.dir), false);
  });
});

describe("updateAuthorizedKeys", () => {
  it("menunggu penulis lain, lalu mengubah isi terbaru", async () => {
    fs.writeFileSync(env.paths.deployAuthorizedKeys, "satu\n");
    const free = holdLock(env.paths.keysLock, "keys");
    const opts = options(0, () => {
      fs.writeFileSync(env.paths.deployAuthorizedKeys, "satu\ndua\n");
      free();
    });
    await updateAuthorizedKeys({ paths: env.paths, sys: opts.sys }, (text) => `${text}tiga\n`);
    assert.equal(fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8"), "satu\ndua\ntiga\n");
    assert.equal(fs.statSync(env.paths.deployAuthorizedKeys).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(env.paths.keysLock), false);
  });

  it(".tmp yang ditukar menjadi symlink tidak diikuti: chown -h, tanpa chmod lewat path", async () => {
    const victim = path.join(env.root, "korban");
    fs.writeFileSync(victim, "rahasia", { mode: 0o640 });
    fs.chmodSync(victim, 0o640);
    const tmp = `${env.paths.deployAuthorizedKeys}.tmp`;
    const write = fs.writeFileSync;
    mock.method(fs, "writeFileSync", (/** @type {string} */ target, /** @type {string} */ data, /** @type {fs.WriteFileOptions} */ options) => {
      write(target, data, options);
      if (target !== tmp) return;
      fs.rmSync(tmp);
      fs.symlinkSync(victim, tmp);
    });
    const { sys, calls } = fakeSystem();
    await updateAuthorizedKeys({ paths: env.paths, sys }, () => "baru\n");
    assert.deepEqual(calls, [`chown -h deploy:deploy ${tmp}`]);
    assert.equal(fs.statSync(victim).mode & 0o777, 0o640);
    assert.equal(fs.readFileSync(victim, "utf8"), "rahasia");
  });

  it("chown gagal → berkas lama tetap, tidak ada .tmp tersisa", async () => {
    fs.writeFileSync(env.paths.deployAuthorizedKeys, "satu\n");
    const { sys } = fakeSystem({ runHook: (cmd) => (cmd === "chown" ? { status: 1, stdout: "", stderr: "invalid user" } : undefined) });
    await assert.rejects(updateAuthorizedKeys({ paths: env.paths, sys }, () => ""), /invalid user/);
    assert.equal(fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8"), "satu\n");
    assert.deepEqual(fs.readdirSync(path.dirname(env.paths.deployAuthorizedKeys)), ["authorized_keys"]);
  });
});
