import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inTransaction, openDatabase } from "../src/db.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "panel-db-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("db", () => {
  it("inTransaction: hasil fn dikembalikan dan perubahan tersimpan", () => {
    const db = openDatabase(path.join(dir, "a.db"));
    db.exec("CREATE TABLE t (n INTEGER)");
    const result = inTransaction(db, () => {
      db.prepare("INSERT INTO t (n) VALUES (?)").run(1);
      db.prepare("INSERT INTO t (n) VALUES (?)").run(2);
      return "ok";
    });
    expect(result).toBe("ok");
    expect(db.prepare("SELECT COUNT(*) AS c FROM t").get()).toEqual({ c: 2 });
    db.close();
  });

  it("inTransaction: fn melempar → semua perubahan dibatalkan dan error dilempar ulang", () => {
    const db = openDatabase(path.join(dir, "b.db"));
    db.exec("CREATE TABLE t (n INTEGER)");
    const boom = new Error("gagal");
    expect(() =>
      inTransaction(db, () => {
        db.prepare("INSERT INTO t (n) VALUES (?)").run(1);
        throw boom;
      }),
    ).toThrow(boom);
    expect(db.prepare("SELECT COUNT(*) AS c FROM t").get()).toEqual({ c: 0 });
    // transaksi sudah ditutup: yang berikutnya bisa mulai lagi
    expect(inTransaction(db, () => 5)).toBe(5);
    db.close();
  });

  it("openDatabase: journal_mode wal, foreign_keys aktif, busy_timeout 5 detik (CLI dan panel menulis file yang sama)", () => {
    const db = openDatabase(path.join(dir, "c.db"));
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    db.close();
  });
});
