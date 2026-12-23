// What can this process see of other apps and of the server? Prints JSON: node look.js <app>,<app>
//   folders   entries of /srv/apps
//   readable  files and folders of others that could be opened
//   processes programs of other users in /proc
//   sockets   sockets of Shiplite that could be opened
"use strict";
const fs = require("node:fs");
const net = require("node:net");

const attempt = (read) => {
  try {
    return read();
  } catch {
    return null;
  }
};

function look(apps) {
  const wanted = [
    ...apps.flatMap((app) =>
      ["", "/app.json", "/state.json", "/current/server.js", "/releases", "/shared", "/shared/.env", "/shared/data/secret.txt"].map((file) => `/srv/apps/${app}${file}`),
    ),
    "/srv/apps/panel/shared/data/panel.db",
    "/etc/shiplite/spaces.json",
    "/etc/shiplite/github.json",
    "/etc/shiplite/dns.json",
    "/etc/shiplite/backup.json",
    "/etc/shiplite/spaces",
    "/var/lib/shiplite/jobs",
    "/var/lib/shiplite/spaces",
  ];
  const readable = wanted.filter((file) => attempt(() => (fs.statSync(file).isDirectory() ? fs.readdirSync(file) : fs.readFileSync(file))) !== null);
  const own = process.getuid();
  const processes = fs
    .readdirSync("/proc")
    .filter((pid) => /^\d+$/.test(pid) && attempt(() => fs.statSync(`/proc/${pid}`).uid !== own) === true)
    .map((pid) => attempt(() => fs.readFileSync(`/proc/${pid}/cmdline`, "utf8")) ?? pid);
  return { folders: fs.readdirSync("/srv/apps"), readable, processes };
}

const opens = (socket) =>
  new Promise((resolve) => {
    const connection = net.connect(socket, () => {
      connection.destroy();
      resolve(true);
    });
    connection.on("error", () => resolve(false));
  });

if (require.main === module) {
  (async () => {
    const sockets = [];
    for (const name of ["admin", "agent"]) if (await opens(`/run/shiplite/${name}.sock`)) sockets.push(name);
    console.log(JSON.stringify({ ...look(process.argv[2].split(",")), sockets }));
  })();
}
module.exports = { look };
