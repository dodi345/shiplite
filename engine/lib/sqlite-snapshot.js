#!/usr/bin/env node
// @ts-check
// Snapshot satu database SQLite dengan API backup SQLite (aman walau app sedang menulis).
// Dijalankan lib/backup.js sebagai USER APP (bukan root): kalau root membuka database WAL, file
// -wal/-shm bisa jadi milik root dan app tidak bisa menulis lagi.
//
//   node lib/sqlite-snapshot.js <sumber.db> <tujuan.db>
// Keluaran: satu baris JSON { ok, integrity, bytes } atau { ok: false, error }.
import fs from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

/** How long to wait for an app that is writing right now. */
const WAIT_MS = 10_000;

const [source, target] = process.argv.slice(2);
try {
  if (!source || !target) throw new Error("pemakaian: sqlite-snapshot <sumber> <tujuan>");
  // mode=rw: never make a file that is gone by now.
  const address = pathToFileURL(source);
  address.searchParams.set("mode", "rw");
  const db = new DatabaseSync(address, { timeout: WAIT_MS });
  try {
    // One read transaction for the whole copy. Without it SQLite starts again after every write of the app, and never
    // finishes for a large database that is written to all the time. With WAL the app goes on writing meanwhile; without
    // WAL its writes wait until the copy is done.
    db.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
    await backup(db, target);
  } finally {
    db.close();
  }
  // Hasil snapshot dijadikan satu file mandiri (tanpa -wal) lalu dicek integritasnya.
  const copy = new DatabaseSync(target);
  let integrity = "";
  try {
    copy.exec("PRAGMA journal_mode = DELETE");
    const rows = /** @type {{ integrity_check: string }[]} */ (copy.prepare("PRAGMA integrity_check").all());
    integrity = rows.map((r) => r.integrity_check).join("; ");
  } finally {
    copy.close();
  }
  // Izin sama seperti sumbernya (tanpa setuid/setgid/sticky), supaya restore mengembalikannya. Terakhir, karena salinannya
  // masih ditulis di atas. Izin baca pemilik selalu ada: sumbernya bisa milik user lain dan dibaca lewat grup, sedangkan
  // salinan ini milik user app dan masih harus dibaca.
  fs.chmodSync(target, (fs.statSync(source).mode & 0o777) | 0o400);
  process.stdout.write(`${JSON.stringify({ ok: integrity === "ok", integrity, bytes: fs.statSync(target).size })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
  process.exitCode = 1;
}
