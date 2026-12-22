// Aplikasi uji untuk release/e2e-apps.sh, tanpa dependency. GET /health → 200 {"ok":true,"release":"<nama>"}.
// Databasenya sengaja dibuka terus dalam mode WAL, seperti aplikasi sungguhan yang dicadangkan selagi berjalan.
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const release = path.basename(fs.realpathSync(process.cwd()));
const { port } = JSON.parse(fs.readFileSync("deploy.json", "utf8"));
const db = new DatabaseSync("data/app.db");
db.exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS catatan (isi TEXT NOT NULL)");

const server = http.createServer((req, res) => {
  const found = req.method === "GET" && req.url === "/health";
  res.writeHead(found ? 200 : 404, { "content-type": "application/json" });
  res.end(JSON.stringify(found ? { ok: true, release } : { error: "tidak ada" }));
});
server.listen(port, "127.0.0.1", () => console.log(`${release} di 127.0.0.1:${port}`));
process.on("SIGTERM", () => {
  db.close();
  process.exit(0);
});
