import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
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

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function openStore(file: string, now: () => Date = () => new Date()) {
  if (file !== ":memory:") mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = openDatabase(file);
  db.exec(SCHEMA);
  const iso = () => now().toISOString();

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

    /** Buat admin baru, atau ganti password + secret 2FA admin yang sudah ada (semua sesinya dihapus). */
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
        } else {
          db.prepare(
            "INSERT INTO users (username, password_hash, totp_secret, created_at) VALUES (?, ?, ?, ?)",
          ).run(username, passwordHash, totpSecret, iso());
        }
      });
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
