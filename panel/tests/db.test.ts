import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStepUp } from "../src/auth/step-up.js";
import { codeAt, generateSecret } from "../src/auth/totp.js";
import { inTransaction, openDatabase } from "../src/db.js";
import { openStore, type User } from "../src/store.js";

/** Tabel panel 0.3 persis seperti di rilis itu. */
const SCHEMA_03 = `
CREATE TABLE users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  username       TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash  TEXT    NOT NULL,
  totp_secret    TEXT    NOT NULL,
  totp_last_step INTEGER,
  created_at     TEXT    NOT NULL
);
CREATE TABLE sessions (
  token_hash TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at TEXT    NOT NULL,
  expires_at TEXT    NOT NULL
);
CREATE TABLE audit (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       TEXT    NOT NULL,
  username TEXT,
  cf_email TEXT,
  ip       TEXT,
  action   TEXT    NOT NULL,
  target   TEXT,
  ok       INTEGER NOT NULL,
  detail   TEXT
);
CREATE INDEX audit_at ON audit (at);
CREATE TABLE trusted_devices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash   TEXT    NOT NULL UNIQUE,
  created_at   TEXT    NOT NULL,
  last_used_at TEXT    NOT NULL
);
CREATE TABLE setup_codes (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash      TEXT    NOT NULL UNIQUE,
  purpose        TEXT    NOT NULL,
  username       TEXT    COLLATE NOCASE,
  pending_secret TEXT,
  expires_at     TEXT    NOT NULL
);
`;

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

  it("inTransaction: a second process that reads and writes at the same time waits, and no change is lost", {
    timeout: 60_000,
  }, async () => {
    const file = path.join(dir, "two.db");
    const db = openDatabase(file);
    db.exec("CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (0)");
    // About the lock, not about the disk: SQLite has no queue for its lock, so on a busy disk, where every commit is slow,
    // two processes that hardly pause can keep each other out for longer than the 5 s that they wait.
    const noDisk = "PRAGMA synchronous = OFF";
    db.exec(noDisk);
    // Reads before it writes, like most transactions of the panel.
    const add = `const add = () => inTransaction(db, () => {
      const { n } = db.prepare("SELECT n FROM t").get();
      db.prepare("UPDATE t SET n = ?").run(n + 1);
    });`;
    const source = `import { inTransaction, openDatabase } from ${JSON.stringify(new URL("../src/db.ts", import.meta.url).href)};
      const db = openDatabase(${JSON.stringify(file)});
      db.exec(${JSON.stringify(noDisk)});
      ${add}
      console.log("ready");
      for (let i = 0; i < 100; i++) { add(); await new Promise((next) => setTimeout(next, 2)); }
      db.close();`;
    const child = spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        source,
      ],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "pipe", "pipe"] },
    );
    let errors = "";
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    const ended = once(child, "exit");
    await once(child.stdout, "data");
    for (let i = 0; i < 100; i++) {
      inTransaction(db, () => {
        const { n } = db.prepare("SELECT n FROM t").get() as { n: number };
        db.prepare("UPDATE t SET n = ?").run(n + 1);
      });
      await new Promise((next) => setTimeout(next, 2));
    }
    const [code] = await ended;
    expect({ code, errors }).toEqual({ code: 0, errors: "" });
    expect(db.prepare("SELECT n FROM t").get()).toEqual({ n: 200 });
    db.close();
  });

  it("openDatabase: journal_mode wal, foreign_keys aktif, busy_timeout 5 detik (CLI dan panel menulis file yang sama)", () => {
    const db = openDatabase(path.join(dir, "c.db"));
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    db.close();
  });

  it("database panel 0.3 dibuka apa adanya: data lama tetap ada dan fungsi 0.4 jalan", () => {
    const file = path.join(dir, "panel.db");
    const now = Date.UTC(2026, 11, 22);
    const secret = generateSecret();
    const old = openDatabase(file);
    old.exec(SCHEMA_03);
    old
      .prepare(
        "INSERT INTO users (username, password_hash, totp_secret, created_at) VALUES (?, ?, ?, ?)",
      )
      .run("admin", "hash", secret, new Date(now).toISOString());
    old.close();

    const store = openStore(file, () => new Date(now));
    const user = store.findUser("admin") as User;
    const { token } = store.createSession(user.id, 1);
    const stepUp = createStepUp({ store, now: () => now });
    expect(stepUp(user, token, codeAt(secret, Math.floor(now / 30_000)))).toEqual({ ok: true });
    store.unlock(token, "tools");
    expect(store.isUnlocked(token, "tools")).toBe(true);
    store.rememberExecJob(token, "job-1");
    expect(store.ownsExecJob(token, "job-1")).toBe(true);
    store.close();
  });
});
