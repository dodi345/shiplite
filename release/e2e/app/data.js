// Isi, rusak, atau tampilkan data aplikasi uji; dijalankan lewat tab Perintah: node data.js isi | rusak | hitung.
"use strict";
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");

const FILES = "data/unggahan";
const db = new DatabaseSync("data/app.db");
db.exec("PRAGMA busy_timeout = 5000");

switch (process.argv[2]) {
  case "isi": {
    const insert = db.prepare("INSERT INTO catatan (isi) VALUES (?)");
    for (let n = 1; n <= 200; n += 1) insert.run(`catatan asli ${n}`);
    fs.mkdirSync(`${FILES}/pribadi`, { recursive: true });
    fs.writeFileSync(`${FILES}/umum.txt`, "berkas umum\n");
    fs.writeFileSync(`${FILES}/pribadi/rapat é.txt`, "berkas pribadi\n");
    fs.writeFileSync(`${FILES}/skrip.sh`, "#!/bin/sh\n");
    fs.symlinkSync("umum.txt", `${FILES}/tautan`);
    // Mode yang berbeda-beda: pemulihan harus mengembalikannya persis.
    fs.chmodSync(FILES, 0o750);
    fs.chmodSync(`${FILES}/umum.txt`, 0o644);
    fs.chmodSync(`${FILES}/pribadi`, 0o700);
    fs.chmodSync(`${FILES}/pribadi/rapat é.txt`, 0o600);
    fs.chmodSync(`${FILES}/skrip.sh`, 0o755);
    break;
  }
  case "rusak":
    db.exec("DELETE FROM catatan; INSERT INTO catatan (isi) VALUES ('rusak')");
    fs.rmSync(`${FILES}/pribadi`, { recursive: true });
    fs.writeFileSync(`${FILES}/umum.txt`, "sudah berubah\n");
    fs.chmodSync(`${FILES}/umum.txt`, 0o666);
    fs.writeFileSync(`${FILES}/baru.txt`, "belum ada saat dicadangkan\n");
    break;
  case "hitung":
    break;
  default:
    throw new Error("pemakaian: node data.js isi | rusak | hitung");
}
// A restored database can be damaged and still answer the count below.
const damage = db.prepare("PRAGMA integrity_check").all().map((line) => line.integrity_check).join("; ");
if (damage !== "ok") throw new Error(`integrity_check: ${damage}`);
const row = db.prepare("SELECT count(*) AS jumlah, count(CASE WHEN isi LIKE 'catatan asli %' THEN 1 END) AS asli FROM catatan").get();
console.log(`catatan=${row.jumlah} asli=${row.asli}`);
db.close();
