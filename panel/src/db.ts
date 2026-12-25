import { DatabaseSync } from "node:sqlite";

// SQLite bawaan Node (node:sqlite): tanpa modul native, jadi paket rilis murni JavaScript.

export type { DatabaseSync };

/**
 * Buka database dengan PRAGMA yang sama untuk semua store panel. CLI kode setup dan panel menulis file yang sama:
 * tunggu kunci tulis sampai 5 detik daripada langsung gagal SQLITE_BUSY.
 */
export function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { timeout: 5000 });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

/**
 * BEGIN → fn → COMMIT; if fn throws: ROLLBACK, then throw again. Inside another transaction: fn at once. IMMEDIATE takes the
 * write lock at the start, where a second process waits for it (`timeout` above). A plain BEGIN takes it at the first
 * write, and fails there at once if the other process has written since the first read.
 */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
