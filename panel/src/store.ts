import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { generateSetupCode, normalizeSetupCode, SETUP_CODE_MINUTES } from "./auth/setup-code.js";
import { inTransaction, openDatabase } from "./db.js";

// Data panel sendiri (SQLite): admin, sesi login, audit. Tidak berisi data app lain.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  username       TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash  TEXT    NOT NULL,
  totp_secret    TEXT    NOT NULL,
  totp_last_step INTEGER,
  created_at     TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at TEXT    NOT NULL,
  expires_at TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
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
CREATE INDEX IF NOT EXISTS audit_at ON audit (at);
CREATE TABLE IF NOT EXISTS trusted_devices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash   TEXT    NOT NULL UNIQUE,
  created_at   TEXT    NOT NULL,
  last_used_at TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS setup_codes (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash      TEXT    NOT NULL UNIQUE,
  purpose        TEXT    NOT NULL,
  username       TEXT    COLLATE NOCASE,
  pending_secret TEXT,
  expires_at     TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS panel_setup_codes (
  code_id INTEGER PRIMARY KEY REFERENCES setup_codes (id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS code_failures (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  at      TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS unlocks (
  session_hash TEXT NOT NULL REFERENCES sessions (token_hash) ON DELETE CASCADE,
  app          TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  PRIMARY KEY (session_hash, app)
);
CREATE TABLE IF NOT EXISTS exec_jobs (
  job_id       TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL REFERENCES sessions (token_hash) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS github_states (
  state_hash   TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL REFERENCES sessions (token_hash) ON DELETE CASCADE,
  expires_at   TEXT NOT NULL
);
`;

export type User = {
  id: number;
  username: string;
  passwordHash: string;
  totpSecret: string;
  totpLastStep: number | null;
};
export type AuditEntry = {
  id: number;
  at: string;
  username: string | null;
  cfEmail: string | null;
  ip: string | null;
  action: string;
  target: string | null;
  ok: boolean;
  detail: string | null;
};

export type SetupPurpose = "first" | "add" | "reset";
export type SetupCode = {
  id: number;
  purpose: SetupPurpose;
  username: string | null;
  pendingSecret: string | null;
  expiresAt: string;
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Perangkat tepercaya berlaku 180 hari sejak terakhir dipakai login; maksimal 20 per user. */
export const TRUSTED_DEVICE_DAYS = 180;
const MAX_TRUSTED_DEVICES = 20;
/** Jendela hitungan kode 2FA salah untuk aksi berisiko (src/auth/step-up.ts). */
const CODE_FAILURE_WINDOW_MS = 15 * 60_000;
/** Lama satu kode 2FA membuka Variabel dan Perintah satu app. */
const UNLOCK_MS = 10 * 60_000;
/** Batas GitHub untuk menyelesaikan pembuatan App. */
const GITHUB_STATE_MS = 60 * 60_000;

export function openStore(file: string, now: () => Date = () => new Date()) {
  if (file !== ":memory:") mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = openDatabase(file);
  db.exec(SCHEMA);
  const iso = () => now().toISOString();
  const codeFailuresSince = () => new Date(now().getTime() - CODE_FAILURE_WINDOW_MS).toISOString();
  const countCodeFailures = (userId: number): number =>
    Number(
      (
        db
          // Tanggal di masa depan = jam server pernah maju; tidak boleh memblokir tanpa batas.
          .prepare(
            "SELECT COUNT(*) AS n FROM code_failures WHERE user_id = ? AND at > ? AND at <= ?",
          )
          .get(userId, codeFailuresSince(), iso()) as { n: number }
      ).n,
    );

  const toUser = (row: Record<string, unknown> | undefined): User | null =>
    row
      ? {
          id: Number(row.id),
          username: String(row.username),
          passwordHash: String(row.password_hash),
          totpSecret: String(row.totp_secret),
          totpLastStep: row.totp_last_step === null ? null : Number(row.totp_last_step),
        }
      : null;

  return {
    /** Koneksi yang sama dipakai penyimpanan metrik (src/monitor/store.ts). */
    db,
    close: () => db.close(),

    findUser(username: string): User | null {
      return toUser(
        db.prepare("SELECT * FROM users WHERE username = ?").get(username) as
          | Record<string, unknown>
          | undefined,
      );
    },

    /**
     * Buat admin baru, atau ganti password + secret 2FA admin yang sudah ada (semua sesi, perangkat tepercaya, dan
     * hitungan kode salahnya dihapus).
     */
    upsertUser(username: string, passwordHash: string, totpSecret: string): void {
      inTransaction(db, () => {
        const existing = db.prepare("SELECT id FROM users WHERE username = ?").get(username) as
          | { id: number }
          | undefined;
        if (existing) {
          db.prepare(
            "UPDATE users SET password_hash = ?, totp_secret = ?, totp_last_step = NULL WHERE id = ?",
          ).run(passwordHash, totpSecret, existing.id);
          db.prepare("DELETE FROM sessions WHERE user_id = ?").run(existing.id);
          db.prepare("DELETE FROM trusted_devices WHERE user_id = ?").run(existing.id);
          db.prepare("DELETE FROM code_failures WHERE user_id = ?").run(existing.id);
        } else {
          db.prepare(
            "INSERT INTO users (username, password_hash, totp_secret, created_at) VALUES (?, ?, ?, ?)",
          ).run(username, passwordHash, totpSecret, iso());
        }
      });
    },

    countUsers(): number {
      return Number((db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n);
    },

    listUsers(): { id: number; username: string; createdAt: string }[] {
      const rows = db
        .prepare("SELECT id, username, created_at FROM users ORDER BY id")
        .all() as Record<string, unknown>[];
      return rows.map((row) => ({
        id: Number(row.id),
        username: String(row.username),
        createdAt: String(row.created_at),
      }));
    },

    /**
     * Sesi, perangkat tepercaya, bukaan, dan hitungan kodenya ikut terhapus (ON DELETE CASCADE). Semua kode setup yang
     * dibuat dari panel juga dihapus, untuk nama siapa pun: admin yang dikeluarkan tidak boleh masih memegang kode
     * yang berlaku. Kode dari terminal untuk nama lain tetap ada.
     */
    deleteUser(id: number): void {
      inTransaction(db, () => {
        db.prepare(
          `DELETE FROM setup_codes WHERE username = (SELECT username FROM users WHERE id = ?)
             OR id IN (SELECT code_id FROM panel_setup_codes)`,
        ).run(id);
        db.prepare("DELETE FROM users WHERE id = ?").run(id);
      });
    },

    /** Kode setup baru; kode lama dengan tujuan + username sama dihapus. Database hanya menyimpan hash-nya. */
    createSetupCode(
      purpose: SetupPurpose,
      username: string | null,
      source: "terminal" | "panel" = "terminal",
    ): { code: string; expiresAt: string } {
      const code = generateSetupCode();
      const expiresAt = new Date(now().getTime() + SETUP_CODE_MINUTES * 60_000).toISOString();
      inTransaction(db, () => {
        db.prepare("DELETE FROM setup_codes WHERE expires_at <= ?").run(iso());
        db.prepare("DELETE FROM setup_codes WHERE purpose = ? AND username IS ?").run(
          purpose,
          username,
        );
        const { lastInsertRowid } = db
          .prepare(
            "INSERT INTO setup_codes (code_hash, purpose, username, expires_at) VALUES (?, ?, ?, ?)",
          )
          .run(sha256(normalizeSetupCode(code) ?? code), purpose, username, expiresAt);
        if (source === "panel")
          db.prepare("INSERT INTO panel_setup_codes (code_id) VALUES (?)").run(lastInsertRowid);
      });
      return { code, expiresAt };
    },

    /** Cari kode (huruf kecil, spasi, tanpa strip boleh). Yang kedaluwarsa dihapus dan dianggap tidak ada. */
    findSetupCode(input: string): SetupCode | null {
      const normalized = normalizeSetupCode(input);
      if (normalized === null) return null;
      const row = db
        .prepare("SELECT * FROM setup_codes WHERE code_hash = ?")
        .get(sha256(normalized)) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (String(row.expires_at) <= iso()) {
        db.prepare("DELETE FROM setup_codes WHERE id = ?").run(Number(row.id));
        return null;
      }
      return {
        id: Number(row.id),
        purpose: String(row.purpose) as SetupPurpose,
        username: row.username === null ? null : String(row.username),
        pendingSecret: row.pending_secret === null ? null : String(row.pending_secret),
        expiresAt: String(row.expires_at),
      };
    },

    setPendingSecret(id: number, secret: string): void {
      db.prepare("UPDATE setup_codes SET pending_secret = ? WHERE id = ?").run(secret, id);
    },

    deleteSetupCode(id: number): void {
      db.prepare("DELETE FROM setup_codes WHERE id = ?").run(id);
    },

    deleteSetupCodes(purpose: SetupPurpose): void {
      db.prepare("DELETE FROM setup_codes WHERE purpose = ?").run(purpose);
    },

    /** Catat langkah TOTP yang dipakai (hanya kalau lebih baru), supaya kode tidak bisa dipakai ulang. */
    consumeTotpStep(userId: number, step: number): boolean {
      const result = db
        .prepare(
          "UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)",
        )
        .run(step, userId, step);
      return result.changes === 1;
    },

    /** Token acak 32 byte; database hanya menyimpan hash SHA-256-nya. */
    createSession(userId: number, hours: number): { token: string; expiresAt: string } {
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(now().getTime() + hours * 3_600_000).toISOString();
      db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(iso());
      db.prepare(
        "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      ).run(sha256(token), userId, iso(), expiresAt);
      return { token, expiresAt };
    },

    findSession(token: string): { userId: number; username: string } | null {
      const row = db
        .prepare(
          "SELECT s.user_id AS userId, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
        )
        .get(sha256(token), iso()) as { userId: number; username: string } | undefined;
      return row ?? null;
    },

    deleteSession(token: string): void {
      db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
    },

    /** Catat satu kode 2FA salah; mengembalikan jumlahnya dalam 15 menit terakhir. */
    addCodeFailure(userId: number): number {
      return inTransaction(db, () => {
        db.prepare("DELETE FROM code_failures WHERE at <= ?").run(codeFailuresSince());
        db.prepare("INSERT INTO code_failures (user_id, at) VALUES (?, ?)").run(userId, iso());
        return countCodeFailures(userId);
      });
    },

    countCodeFailures,

    /**
     * Buka Variabel dan Perintah satu app untuk sesi ini; mengembalikan waktu berakhirnya. Sesi yang sudah tidak ada
     * (keluar di tengah permintaan) tidak membuka apa pun.
     */
    unlock(sessionToken: string, app: string): string {
      const expiresAt = new Date(now().getTime() + UNLOCK_MS).toISOString();
      inTransaction(db, () => {
        db.prepare("DELETE FROM unlocks WHERE expires_at <= ?").run(iso());
        db.prepare(
          "INSERT OR REPLACE INTO unlocks (session_hash, app, expires_at) SELECT token_hash, ?, ? FROM sessions WHERE token_hash = ?",
        ).run(app, expiresAt, sha256(sessionToken));
      });
      return expiresAt;
    },

    isUnlocked(sessionToken: string, app: string): boolean {
      const row = db
        .prepare(
          "SELECT 1 FROM unlocks u JOIN sessions s ON s.token_hash = u.session_hash WHERE u.session_hash = ? AND u.app = ? AND u.expires_at > ? AND s.expires_at > ?",
        )
        .get(sha256(sessionToken), app, iso(), iso());
      return row !== undefined;
    },

    /** Tandai pekerjaan `app-exec` sebagai milik sesi yang menjalankannya (hilang bersama sesi). */
    rememberExecJob(sessionToken: string, jobId: string): void {
      db.prepare(
        "INSERT OR REPLACE INTO exec_jobs (job_id, session_hash) SELECT ?, token_hash FROM sessions WHERE token_hash = ?",
      ).run(jobId, sha256(sessionToken));
    },

    ownsExecJob(sessionToken: string, jobId: string): boolean {
      const row = db
        .prepare(
          "SELECT 1 FROM exec_jobs j JOIN sessions s ON s.token_hash = j.session_hash WHERE j.job_id = ? AND j.session_hash = ? AND s.expires_at > ?",
        )
        .get(jobId, sha256(sessionToken), iso());
      return row !== undefined;
    },

    /** Sambungan GitHub yang dimulai sesi ini; database hanya menyimpan hash `state`-nya (hilang bersama sesi). */
    rememberGithubState(sessionToken: string, state: string): void {
      const expiresAt = new Date(now().getTime() + GITHUB_STATE_MS).toISOString();
      inTransaction(db, () => {
        db.prepare("DELETE FROM github_states WHERE expires_at <= ?").run(iso());
        db.prepare(
          "INSERT OR REPLACE INTO github_states (state_hash, session_hash, expires_at) SELECT ?, token_hash, ? FROM sessions WHERE token_hash = ?",
        ).run(sha256(state), expiresAt, sha256(sessionToken));
      });
    },

    /** true = `state` milik sesi ini dan masih berlaku; sekaligus dihapus, jadi hanya sekali pakai. */
    takeGithubState(sessionToken: string, state: string): boolean {
      const result = db
        .prepare(
          "DELETE FROM github_states WHERE state_hash = ? AND session_hash = ? AND expires_at > ?",
        )
        .run(sha256(state), sha256(sessionToken), iso());
      return result.changes === 1;
    },

    /**
     * Perangkat tepercaya baru (browser yang berhasil login atau menyelesaikan setup): token acak 32 byte, database
     * hanya menyimpan hash SHA-256-nya. Lebih dari 20 per user: yang paling lama tidak dipakai dihapus.
     */
    createTrustedDevice(userId: number): string {
      const token = randomBytes(32).toString("base64url");
      inTransaction(db, () => {
        db.prepare(
          "INSERT INTO trusted_devices (user_id, token_hash, created_at, last_used_at) VALUES (?, ?, ?, ?)",
        ).run(userId, sha256(token), iso(), iso());
        db.prepare(
          `DELETE FROM trusted_devices WHERE user_id = ? AND id NOT IN (
             SELECT id FROM trusted_devices WHERE user_id = ? ORDER BY last_used_at DESC, id DESC LIMIT ?
           )`,
        ).run(userId, userId, MAX_TRUSTED_DEVICES);
      });
      return token;
    },

    /** Perangkat tepercaya dari token cookie; null kalau tidak ada atau 180 hari tidak dipakai. */
    findTrustedDevice(token: string): { id: number; userId: number; username: string } | null {
      if (token === "") return null;
      const since = new Date(now().getTime() - TRUSTED_DEVICE_DAYS * 86_400_000).toISOString();
      const row = db
        .prepare(
          "SELECT d.id, d.user_id AS userId, u.username FROM trusted_devices d JOIN users u ON u.id = d.user_id WHERE d.token_hash = ? AND d.last_used_at > ?",
        )
        .get(sha256(token), since) as { id: number; userId: number; username: string } | undefined;
      return row
        ? { id: Number(row.id), userId: Number(row.userId), username: row.username }
        : null;
    },

    touchTrustedDevice(id: number): void {
      db.prepare("UPDATE trusted_devices SET last_used_at = ? WHERE id = ?").run(iso(), id);
    },

    audit(entry: Omit<AuditEntry, "id" | "at">): void {
      db.prepare(
        "INSERT INTO audit (at, username, cf_email, ip, action, target, ok, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        iso(),
        entry.username,
        entry.cfEmail,
        entry.ip,
        entry.action,
        entry.target,
        entry.ok ? 1 : 0,
        entry.detail,
      );
    },

    listAudit(limit: number): AuditEntry[] {
      const rows = db
        .prepare("SELECT * FROM audit ORDER BY id DESC LIMIT ?")
        .all(Math.min(Math.max(limit, 1), 500)) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: Number(row.id),
        at: String(row.at),
        username: row.username === null ? null : String(row.username),
        cfEmail: row.cf_email === null ? null : String(row.cf_email),
        ip: row.ip === null ? null : String(row.ip),
        action: String(row.action),
        target: row.target === null ? null : String(row.target),
        ok: row.ok === 1,
        detail: row.detail === null ? null : String(row.detail),
      }));
    },
  };
}

export type Store = ReturnType<typeof openStore>;
