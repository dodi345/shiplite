// @ts-check
// An app that writes to its database all the time: node sqlite-writer.js <file> <journal mode> <pause in ms> <rows at the start>
// Both tables have the same number of rows after every transaction. Any message is answered with that number.
import { DatabaseSync } from "node:sqlite";

const [file = "", mode = "", pause, start] = process.argv.slice(2);
// `node --test` without arguments runs every file below test/, this one too.
if (file === "") process.exit();
const db = new DatabaseSync(file, { timeout: 10_000 });
db.exec(`PRAGMA journal_mode = ${mode}; PRAGMA synchronous = NORMAL;
  CREATE TABLE a (id INTEGER PRIMARY KEY, t TEXT); CREATE TABLE b (id INTEGER PRIMARY KEY, t TEXT); CREATE INDEX ia ON a (t); CREATE INDEX ib ON b (t)`);
const inserts = ["a", "b"].map((table) => db.prepare(`INSERT INTO ${table} (t) VALUES (?)`));
const change = db.prepare("UPDATE a SET t = ? WHERE id = ?");
const text = () => `${Math.random()}`.repeat(6);
let rows = 0;

/** @param {number} count */
function write(count) {
  db.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < count; i += 1) {
    const t = text();
    for (const insert of inserts) insert.run(t);
  }
  // Pages all over the file, not only new ones at its end.
  for (let i = 0; i < 5; i += 1) change.run(text(), 1 + Math.floor(Math.random() * Math.max(rows, 1)));
  db.exec("COMMIT");
  rows += count;
}

while (rows < Number(start)) write(1000);
process.on("message", () => process.send?.(rows));
process.on("disconnect", () => process.exit());
const again = () => {
  write(5);
  setTimeout(again, Number(pause));
};
again();
process.send?.(rows);
