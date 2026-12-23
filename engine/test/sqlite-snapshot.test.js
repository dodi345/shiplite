// @ts-check
// The snapshot of a database, with real writers in another process.
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";

const SCRIPT = path.join(import.meta.dirname, "..", "lib", "sqlite-snapshot.js");
const QUIET = "--disable-warning=ExperimentalWarning";

/** @type {string} */
let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "shiplite-snapshot-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** @param {string} source @param {string} [target] */
function snapshot(source, target = path.join(dir, "snapshot.db")) {
  const { stdout, stderr, error } = spawnSync(process.execPath, [QUIET, SCRIPT, source, target], { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" });
  assert.equal(error, undefined, stderr);
  return JSON.parse(stdout);
}

/** Rows in both tables, which every transaction of the writer keeps the same. @param {string} file */
function rows(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const count = (/** @type {string} */ table) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
    return [count("a"), count("b")];
  } finally {
    db.close();
  }
}

describe("sqlite-snapshot", () => {
  for (const [mode, pause, start] of [["WAL", "1", "50000"], ["DELETE", "5", "20000"]]) {
    it(`${mode}: whole and up to date while another process writes all the time`, { timeout: 60_000 }, async () => {
      const file = path.join(dir, "app.db");
      const writer = fork(path.join(import.meta.dirname, "fixtures", "sqlite-writer.js"), [file, String(mode), String(pause), String(start)], { execArgv: [QUIET] });
      const answer = () => new Promise((resolve) => writer.once("message", resolve));
      try {
        await answer(); // it is writing now
        for (let i = 0; i < 3; i += 1) {
          writer.send("rows");
          const before = Number(await answer());
          const target = path.join(dir, `${i}.db`);
          assert.deepEqual(snapshot(file, target), { ok: true, integrity: "ok", bytes: fs.statSync(target).size });
          const [a = 0, b = 0] = rows(target);
          assert.equal(a, b);
          assert.ok(a >= before, `${a} rows, ${before} were there before`);
        }
      } finally {
        writer.kill("SIGKILL");
      }
    });
  }

  it("a database that stays locked: says so soon", { timeout: 30_000 }, () => {
    const file = path.join(dir, "app.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE a (x); BEGIN EXCLUSIVE; INSERT INTO a VALUES (1)");
    assert.deepEqual(snapshot(file), { ok: false, error: "database is locked" });
    db.close();
  });

  it("a file that is gone is not made; any name works; one that only looks like SQLite is refused", () => {
    assert.equal(snapshot(path.join(dir, "gone.db")).ok, false);
    assert.equal(fs.existsSync(path.join(dir, "gone.db")), false);
    for (const name of ["a b#?.db", "%41.db", "é&mode=ro.db"]) {
      const db = new DatabaseSync(path.join(dir, name));
      db.exec("CREATE TABLE a (x)");
      db.close();
      assert.equal(snapshot(path.join(dir, name)).ok, true, name);
    }
    fs.writeFileSync(path.join(dir, "half.db"), Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(5000, 7)]));
    assert.deepEqual(snapshot(path.join(dir, "half.db")), { ok: false, error: "file is not a database" });
  });
});
