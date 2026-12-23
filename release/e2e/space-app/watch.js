// What can an app see of the server through another process of its own user, also after that process has ended?
// node watch.js <app>,<app> <seconds>: keeps /proc/<pid>/root of every new process open, waits until those processes are
// gone, and then prints JSON:
//   held     how many of these views were held
//   during   what they showed when they were opened, while the process was alive
//   after    what they show now that it has ended
// Both have:
//   own       in how many views this app could read its own file: the proof that a view was looked at at all
//   folders   entries of /srv/apps
//   readable  code, variables and data of the named apps that could be opened. app.json is not looked for:
//             engine/README.md says that an app can read it this way.
"use strict";
const fs = require("node:fs");

const [apps, seconds] = [process.argv[2].split(","), Number(process.argv[3])];
const OWN_FILE = `/srv/apps/${JSON.parse(fs.readFileSync("deploy.json", "utf8")).name}/shared/data/secret.txt`;
const pids = () => fs.readdirSync("/proc").filter((pid) => /^\d+$/.test(pid));
const attempt = (action) => {
  try {
    return action();
  } catch {
    return null;
  }
};
const canRead = (file) => attempt(() => fs.readFileSync(file)) !== null;

const newReport = () => ({ own: 0, folders: new Set(), readable: new Set() });
const printable = ({ own, folders, readable }) => ({ own, folders: [...folders].sort(), readable: [...readable].sort() });
function look(fd, report) {
  const view = `/proc/self/fd/${fd}`;
  if (canRead(`${view}${OWN_FILE}`)) report.own += 1;
  for (const folder of attempt(() => fs.readdirSync(`${view}/srv/apps`)) ?? []) report.folders.add(folder);
  for (const app of apps) {
    const dir = `/srv/apps/${app}`;
    // Not through `current`: that link starts at "/", which is the view of this program.
    const releases = (attempt(() => fs.readdirSync(`${view}${dir}/releases`)) ?? []).map((release) => `releases/${release}/deploy.json`);
    for (const file of ["shared/.env", "shared/data/secret.txt", ...releases]) if (canRead(`${view}${dir}/${file}`)) report.readable.add(`${dir}/${file}`);
  }
}

const known = new Set(pids());
const held = new Map();
const [during, after] = [newReport(), newReport()];
const end = Date.now() + seconds * 1000;
while (Date.now() < end) {
  for (const pid of pids()) {
    if (known.has(pid)) continue;
    const fd = attempt(() => fs.openSync(`/proc/${pid}/root`, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY));
    if (fd === null) continue; // not ours, or not yet
    known.add(pid);
    held.set(pid, fd);
    look(fd, during);
  }
}
const running = [...held.keys()].filter((pid) => fs.existsSync(`/proc/${pid}`));
if (running.length > 0) throw new Error(`${running.length} processes are still there; watch longer`);
for (const fd of held.values()) look(fd, after);
console.log(JSON.stringify({ held: held.size, during: printable(during), after: printable(after) }));
