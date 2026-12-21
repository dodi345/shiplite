// App uji untuk release/smoke-test.sh, tanpa dependency. GET /health → 200 {"ok":true,"release":"<nama>"}.
// Nama release = folder kerja yang sebenarnya (/srv/apps/hello/current menunjuk ke releases/<waktu>-<sha>), supaya
// uji bisa memastikan versi yang sedang jalan, bukan hanya yang tercatat. Port dibaca dari deploy.json di release.
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const release = path.basename(fs.realpathSync(process.cwd()));
const { port } = JSON.parse(fs.readFileSync("deploy.json", "utf8"));

http
  .createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, release }));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found\n");
  })
  .listen(port, "127.0.0.1", () => console.log(`hello ${release} di 127.0.0.1:${port}`));
