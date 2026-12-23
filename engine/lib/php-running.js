// @ts-check
// Which services still run a PHP that an update replaced on disk. Only reads.
import fs from "node:fs";
import path from "node:path";
import { RuntimeError } from "./errors.js";
import { appPaths, listAppNames } from "./registry.js";
import { installedWorkers, workerUnit } from "./workers.js";

/** @typedef {{ app: string, unit: string }} AppUnit */

/** An extension that was replaced, in /proc/<pid>/maps. Shared memory of opcache is there too, as "/dev/zero (deleted)". */
const DELETED_EXTENSION = / \/usr\/lib\/php\/.* \(deleted\)$/m;

/**
 * The services and workers of apps that run and have a replaced PHP program or extension loaded: they keep it until they
 * are restarted.
 * @param {{ paths: import("./system.js").PlatformPaths, sys: import("./system.js").System }} ctx
 * @returns {AppUnit[]} by app, its service before its workers
 */
export function unitsWithOldPhp({ paths, sys }) {
  const units = listAppNames(paths).flatMap((app) =>
    [appPaths(paths, app).unit, ...installedWorkers(paths, app).map((worker) => workerUnit(app, worker))].map((unit) => ({ app, unit })),
  );
  if (units.length === 0) return [];
  const { status, stdout } = sys.run("systemctl", ["show", "-p", "Id", "-p", "ControlGroup", ...units.map(({ unit }) => unit)]);
  if (status !== 0) throw new RuntimeError("systemd tidak menjawab");
  /** unit → control group; empty when it is not running @type {Map<string, string>} */
  const groups = new Map();
  for (const block of stdout.split("\n\n")) {
    const value = (/** @type {string} */ key) => new RegExp(`^${key}=(.*)$`, "m").exec(block)?.[1] ?? "";
    groups.set(value("Id"), value("ControlGroup"));
  }
  /** "" for a process that ended meanwhile. @param {() => string} read */
  const orNothing = (read) => {
    try {
      return read();
    } catch {
      return "";
    }
  };
  const hasOldPhp = (/** @type {string} */ pid) => {
    const proc = path.join(paths.root, "proc", pid);
    const program = orNothing(() => fs.readlinkSync(path.join(proc, "exe")));
    if (path.basename(program).startsWith("php") && program.endsWith(" (deleted)")) return true;
    return DELETED_EXTENSION.test(orNothing(() => fs.readFileSync(path.join(proc, "maps"), "utf8")));
  };
  return units.filter(({ unit }) => {
    const group = groups.get(unit) ?? "";
    if (group === "") return false;
    const list = orNothing(() => fs.readFileSync(path.join(paths.root, "sys", "fs", "cgroup", group, "cgroup.procs"), "utf8"));
    return list.split("\n").filter(Boolean).some(hasOldPhp);
  });
}
