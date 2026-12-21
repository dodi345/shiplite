import { DatabaseSync } from "node:sqlite";

// SQLite bawaan Node (node:sqlite): tanpa modul native, jadi paket rilis murni JavaScript.

export type { DatabaseSync };

/** Buka database dengan PRAGMA yang sama untuk semua store panel. */
export function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

/** BEGIN → fn → COMMIT; kalau fn melempar: ROLLBACK lalu lempar ulang. */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
