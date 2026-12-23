// App for release/e2e-spaces.sh, without dependencies.
//
//   GET /health            200 {"ok":true,"release":"<name>"}
//   GET /look?apps=a,b     what this service can see of other apps (look.js)
//   GET /watch?apps=a,b&seconds=9   what it sees through other processes of its own user (watch.js)
//   GET /memory?mb=400     hold this much RAM
//   GET /cpu?busy=6&seconds=20   run this many busy programs
"use strict";
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { look } = require("./look.js");

const release = path.basename(fs.realpathSync(process.cwd()));
const { port } = JSON.parse(fs.readFileSync("deploy.json", "utf8"));
const held = [];
const SECRET_FILE = "data/secret.txt";
if (!fs.existsSync(SECRET_FILE)) fs.writeFileSync(SECRET_FILE, `${process.env.APP_SECRET}\n`);

const ANSWERS = {
  "/health": () => ({ ok: true, release }),
  "/look": (query) => look(query.get("apps").split(",")),
  "/memory": (query) => {
    held.length = 0;
    for (let mb = 0; mb < Number(query.get("mb")); mb += 10) held.push(Buffer.alloc(10 * 1024 * 1024, 1));
    return { held: held.length * 10 };
  },
  "/cpu": (query) => {
    for (let n = 0; n < Number(query.get("busy")); n += 1) spawn("timeout", [query.get("seconds"), "sh", "-c", "while :; do :; done"], { stdio: "ignore" });
    return { ok: true };
  },
};

http
  .createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/watch") {
      const args = ["watch.js", url.searchParams.get("apps"), url.searchParams.get("seconds")];
      execFile(process.execPath, args, (error, stdout) => response.writeHead(error ? 500 : 200).end(error ? error.message : stdout));
      return;
    }
    const answer = ANSWERS[url.pathname];
    response.writeHead(answer ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(answer ? answer(url.searchParams) : { error: "not found" }));
  })
  .listen(port, "127.0.0.1", () => console.log(`${release} on 127.0.0.1:${port}`));
process.on("SIGTERM", () => process.exit(0));
