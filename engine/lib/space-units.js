// @ts-check
// Quotas of a space (lib/spaces.js). RAM, swap, CPU and processes are the limits of a systemd slice, shiplite-<id>.slice,
// that holds every app, worker and one-off command of the space. An app joins a slice only when it starts; new limits of
// a slice work at once. The panel app and Shiplite's own units stay in system.slice, which gets the same CPU weight as all
// spaces together. Disk is measured with du, not locked: from 100% new work is refused, and what runs keeps running. The
// databases that were made here for a space count too; how large they are is asked from their servers.
import fs from "node:fs";
import path from "node:path";
import { isPlanned, readBackupState } from "./backup.js";
import { readDatabases } from "./databases.js";
import { DeployError } from "./errors.js";
import { isService, NAME_RE } from "./manifest.js";
import { PANEL_NAME } from "./panel.js";
import { appPaths, isRegistered, listAppNames, maskUserManager, protectReleases } from "./registry.js";
import { appsOf, leftoverSpace, MIN_LIMITS, PANEL_SPACE, readSpaces, requireSpace, sliceName, sliceOf, spaceOf, spacePaths, withSpacesLock } from "./spaces.js";
import { must, serverSize } from "./system.js";
import { installedWorkers, SPACE_CONF, SPACE_CONF_HEADER, unitsOfApp, writeUnitFile, writeWorkerSpace } from "./workers.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {import("./spaces.js").Space} Space */
/** @typedef {import("./spaces.js").SpaceLimits} SpaceLimits */
/** @typedef {{ paths: PlatformPaths, sys: System }} Context */

const CPU_WEIGHT = 100;
const TASKS_MAX = 512;
const SLICE_FILE_RE = /^shiplite-(main|s[a-z0-9]{5})\.slice$/;
/** RAM of the system, Caddy and the panel, measured on a real server on 2026-12-23. */
const RESERVED_MEMORY_MB = 550;
const RESERVED_DISK = 0.2;
const MB = 1024 ** 2;

/** @param {string} file @returns {string | null} */
function readOrNull(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** "300M" → 300, "1.5G" → 1536 (parseManifest has checked the form). @param {string} memory */
export const megabytes = (memory) => Math.round(Number.parseFloat(memory) * (memory.endsWith("G") ? 1024 : 1));

// ---- Slices and drop-ins ------------------------------------------------------------------

/**
 * Swap for a space: the same share as its RAM has of the server's. 0 when that cannot be read.
 * @param {PlatformPaths} paths
 * @param {number} memoryMb
 */
function swapShare(paths, memoryMb) {
  const server = serverSize(paths);
  return server.memoryMb === 0 ? 0 : Math.floor(server.swapMb * Math.min(1, memoryMb / server.memoryMb));
}

/** @param {PlatformPaths} paths @param {string} id */
const sliceFile = (paths, id) => path.join(paths.systemdDir, sliceName(id));

/**
 * @param {PlatformPaths} paths
 * @param {Space} space
 * @param {boolean} alone it is the only space: without limits it then has none at all, as before spaces existed
 */
function writeSlice(paths, { id, limits }, alone) {
  const tasks = alone && limits === null ? "" : `TasksMax=${TASKS_MAX}\n`;
  const memory = limits === null ? "" : `MemoryMax=${limits.memoryMb}M\nMemorySwapMax=${swapShare(paths, limits.memoryMb)}M\n`;
  const text = `${SPACE_CONF_HEADER}[Unit]\nDescription=Shiplite space ${id}\n\n[Slice]\nCPUWeight=${CPU_WEIGHT}\n${tasks}${memory}`;
  writeUnitFile(sliceFile(paths, id), text);
}

/**
 * Put the service of an app in the slice of its space from its next start on; the caller reloads systemd. Its workers:
 * writeWorkerSpace.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @throws {DeployError} the space cannot be determined
 */
export function writeAppSpace(paths, name) {
  const slice = sliceOf(paths, name);
  if (slice === null) return;
  // Without the file systemd makes a slice without limits.
  const spaces = readSpaces(paths);
  const space = spaces.find((item) => sliceName(item.id) === slice);
  if (space !== undefined && !fs.existsSync(sliceFile(paths, space.id))) writeSlice(paths, space, spaces.length === 1);
  writeUnitFile(path.join(appPaths(paths, name).dropInDir, SPACE_CONF), `${SPACE_CONF_HEADER}[Service]\nSlice=${slice}\n`);
}

/**
 * Write the slice of every space (without limits: no memory lines) and 20-space.conf of every installed app and
 * worker, and remove the slices of spaces that are gone. Restarts nothing: see pendingRestart in readSpaceUsage. An app
 * whose space cannot be determined is left as it is, and logged.
 * @param {Context} ctx
 */
export async function syncSpaceUnits(ctx) {
  const { paths, sys } = ctx;
  // In the lock: a list read before another change of the limits must not be written after it.
  await withSpacesLock(ctx, async () => {
    const spaces = readSpaces(paths);
    for (const space of spaces) writeSlice(paths, space, spaces.length === 1);
    let complete = true;
    for (const name of listAppNames(paths)) {
      try {
        // No folder: a static site, or not deployed yet. The deployment writes the file.
        if (fs.existsSync(appPaths(paths, name).dropInDir)) writeAppSpace(paths, name);
        for (const worker of installedWorkers(paths, name)) writeWorkerSpace(paths, name, worker);
      } catch (error) {
        if (!(error instanceof DeployError)) throw error;
        complete = false;
        sys.log(`! ${error.message}`);
      }
      // Isolation of apps from before 0.6: close the release folder of services (the type is read from the files, after
      // the chown and right before the chmod), mask the user manager. No restart. Only as root (the install's `space
      // sync`; the panel's own sync runs as root too). Its own try/catch so one app's chown/mask failure (not a
      // DeployError) is logged and skipped, without aborting the whole sync or blocking daemon-reload.
      if (process.getuid?.() === 0) {
        try {
          const app = appPaths(paths, name);
          protectReleases(sys, app);
          maskUserManager(sys, paths, app.user);
        } catch (error) {
          sys.log(`! Izin folder atau mask aplikasi ${name} gagal dipasang, dilewati: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    // An app that was left as it is may still need its slice.
    for (const file of complete ? fs.readdirSync(paths.systemdDir) : []) {
      const id = SLICE_FILE_RE.exec(file)?.[1];
      if (id !== undefined && !spaces.some((space) => space.id === id)) fs.rmSync(path.join(paths.systemdDir, file));
    }
    // Always, also when no file changed: an earlier reload may have failed.
    must(sys.run, "systemctl", ["daemon-reload"]);
  });
}

/**
 * syncSpaceUnits after work that is done anyway: a failure is only logged. The nightly run does it again.
 * @param {Context} ctx
 */
export async function trySyncSpaceUnits(ctx) {
  try {
    await syncSpaceUnits(ctx);
  } catch (error) {
    ctx.sys.log(`! Batas RAM dan CPU ruang belum terpasang: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * An even split of the server.
 * @param {{ memTotalMb: number, diskTotalMb: number, spaces: number }} server spaces: how many
 * @returns {{ limits: SpaceLimits, fits: boolean }} for each space; fits false = the smallest useful amount of RAM, which
 *   together is more than the server has for apps
 */
export function suggestLimits({ memTotalMb, diskTotalMb, spaces }) {
  const share = Math.floor((memTotalMb - RESERVED_MEMORY_MB) / spaces);
  const diskMb = Math.floor((diskTotalMb * (1 - RESERVED_DISK)) / spaces);
  return { limits: { memoryMb: Math.max(share, MIN_LIMITS.memoryMb), diskMb }, fits: share >= MIN_LIMITS.memoryMb };
}

/**
 * What the server has, and an even split for one space more than now. null = the totals cannot be read.
 * @param {PlatformPaths} paths
 * @returns {{ server: { memoryMb: number, diskMb: number, reservedMemoryMb: number } | null, suggested: SpaceLimits | null }}
 */
export function serverTotals(paths) {
  const { memoryMb, diskMb } = serverSize(paths);
  if (memoryMb === 0 || diskMb === 0) return { server: null, suggested: null };
  const { limits } = suggestLimits({ memTotalMb: memoryMb, diskTotalMb: diskMb, spaces: readSpaces(paths).length + 1 });
  return { server: { memoryMb, diskMb, reservedMemoryMb: RESERVED_MEMORY_MB }, suggested: limits };
}

/**
 * Warning for the deploy log: the app may use more RAM than its whole space has.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {import("./manifest.js").Manifest} manifest
 * @returns {string | null}
 */
export function memoryWarning(paths, name, manifest) {
  const limits = readSpaces(paths).find(({ id }) => id === spaceOf(paths, name))?.limits;
  if (!limits || !isService(manifest)) return null;
  const wanted = [manifest, ...manifest.workers].reduce((sum, { memory }) => sum + megabytes(memory), 0);
  if (wanted <= limits.memoryMb) return null;
  return `deploy.json mengizinkan RAM ${wanted} MB (aplikasi beserta worker), lebih besar daripada jatah ${limits.memoryMb} MB; aplikasi dihentikan sistem jika jatah itu habis`;
}

// ---- Use ----------------------------------------------------------------------------------

/**
 * Where systemd runs these units now; a unit that does not run has group "".
 * @param {System} sys
 * @param {string[]} units
 * @returns {Map<string, { group: string, pid: string }>}
 * @throws {DeployError} systemd does not answer; an empty answer would mean that nothing runs
 */
function runningUnits(sys, units) {
  if (units.length === 0) return new Map();
  // Unknown units are no failure: they are answered with empty values.
  const { status, stdout } = sys.run("systemctl", ["show", "-p", "Id", "-p", "ControlGroup", "-p", "MainPID", ...units]);
  if (status !== 0) throw new DeployError("pemakaian tidak dapat dibaca: systemd tidak menjawab; coba lagi nanti");
  return new Map(
    stdout.split("\n\n").map((block) => {
      const value = (/** @type {string} */ key) => new RegExp(`^${key}=(.*)$`, "m").exec(block)?.[1] ?? "";
      return [value("Id"), { group: value("ControlGroup"), pid: value("MainPID") }];
    }),
  );
}

/**
 * RAM and CPU of a slice, from the kernel. null = nothing runs in it.
 * @param {PlatformPaths} paths
 * @param {string} id
 */
function sliceUse(paths, id) {
  const read = (/** @type {string} */ file) => readOrNull(path.join(paths.root, "sys", "fs", "cgroup", "shiplite.slice", sliceName(id), file));
  const field = (/** @type {string} */ file, /** @type {string} */ key) => {
    const value = new RegExp(`^${key} (\\d+)$`, "m").exec(read(file) ?? "")?.[1];
    return value === undefined ? null : Number(value);
  };
  const current = read("memory.current");
  // The kernel drops this file cache before it stops an app; with it, a space with much data always seems full.
  const cache = field("memory.stat", "inactive_file") ?? 0;
  return {
    memoryMb: current === null ? null : Math.round(Math.max(0, Number(current) - cache) / MB),
    cpuUsec: field("cpu.stat", "usage_usec"),
  };
}

/**
 * What systemd runs in the slice of a space now: services of apps, and commands, whose units have no fixed name.
 * @param {PlatformPaths} paths
 * @param {string} id
 */
export function unitsInSlice(paths, id) {
  const dir = path.join(paths.root, "sys", "fs", "cgroup", "shiplite.slice", sliceName(id));
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((entry) => /\.(service|scope)$/.test(entry)) : [];
}

/**
 * Until when all apps and databases of a space are safe: the oldest of their latest successful backups. A database of
 * somebody else only counts when it is backed up here.
 * @param {PlatformPaths} paths
 * @param {string} space
 * @param {string[]} names its apps
 * @returns {string | null} null = there is one without a backup, or nothing at all
 */
export function oldestBackup(paths, space, names) {
  const own = spacePaths(paths, space);
  const { apps, databases = {} } = readBackupState(own);
  const times = names.map((name) => (Object.hasOwn(apps, name) ? apps[name]?.lastSuccessAt : null) ?? null);
  try {
    times.push(...readDatabases(own).filter((database) => isPlanned(database, true)).map(({ id }) => databases[id]?.lastSuccessAt ?? null));
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
    return null; // which databases there are is not known
  }
  return times.includes(null) ? null : (times.sort()[0] ?? null);
}

/**
 * @param {Context} ctx
 * @param {(id: string) => boolean} [wanted] default: every space
 * @returns {{ space: string, memoryMb: number | null, cpuUsec: number | null, diskMb: number | null, diskAt: string | null, limits: SpaceLimits | null, pendingRestart: string[] }[]}
 *   cpuUsec counts from the first start in the slice; pendingRestart: apps that run, or have a worker that runs, outside
 *   the slice, so without the limits and not in memoryMb and cpuUsec, or without the isolation of folders.
 */
export function readSpaceUsage({ paths, sys }, wanted = () => true) {
  const spaces = readSpaces(paths)
    .filter(({ id }) => wanted(id))
    .map((space) => {
      const apps = appsOf(paths, space.id).filter((name) => name !== PANEL_NAME);
      return { ...space, apps: apps.map((name) => ({ name, units: unitsOfApp(paths, name) })) };
    });
  const running = runningUnits(sys, spaces.flatMap(({ apps }) => apps.flatMap(({ units }) => units)));
  return spaces.map(({ id, limits, apps }) => {
    const outside = (/** @type {string} */ unit) => {
      const { group, pid } = running.get(unit) ?? { group: "", pid: "" };
      if (group === "") return false;
      // Started between the new engine and the new app@.service of an update: in the slice, but it sees every app.
      const mounts = readOrNull(path.join(paths.root, "proc", pid, "mountinfo"));
      const open = mounts !== null && !mounts.split("\n").some((line) => line.split(" ")[4] === paths.apps);
      return open || !group.split("/").includes(sliceName(id));
    };
    const disk = readDisk(paths, id);
    return {
      space: id,
      ...sliceUse(paths, id),
      diskMb: disk?.diskMb ?? null,
      diskAt: disk?.at ?? null,
      limits,
      pendingRestart: apps.filter(({ units }) => units.some(outside)).map(({ name }) => name),
    };
  });
}

// ---- Disk ---------------------------------------------------------------------------------

/** @param {PlatformPaths} paths @param {string} id */
const diskFile = (paths, id) => path.join(paths.spacesState, id, "disk.json");

/**
 * @param {PlatformPaths} paths
 * @param {string} id
 * @returns {{ diskMb: number, databases: Record<string, number>, at: string } | null} diskMb: of everything; databases: bytes
 *   by user of a database, also counted in diskMb; null = not measured yet
 */
function readDisk(paths, id) {
  try {
    const { diskMb, databases = {}, at } = JSON.parse(fs.readFileSync(diskFile(paths, id), "utf8"));
    const areSizes = databases !== null && typeof databases === "object" && Object.values(databases).every((bytes) => Number.isSafeInteger(bytes));
    return Number.isSafeInteger(diskMb) && areSizes && typeof at === "string" ? { diskMb, databases, at } : null;
  } catch {
    return null;
  }
}

/** Folders of a space in /srv/apps, also those of apps that were removed without their data. @param {PlatformPaths} paths @param {string} id */
function foldersOf(paths, id) {
  const left = (/** @type {string} */ name) => {
    if (!NAME_RE.test(name) || isRegistered(paths, name)) return false;
    try {
      return leftoverSpace(paths, name) === id;
    } catch (error) {
      if (error instanceof DeployError) return false;
      throw error;
    }
  };
  const names = [...appsOf(paths, id), ...(fs.existsSync(paths.apps) ? fs.readdirSync(paths.apps).filter(left) : [])];
  return names.filter((name) => name !== PANEL_NAME).sort().map((name) => appPaths(paths, name).dir);
}

/** @param {System} sys @param {string[]} folders @returns {number} MB */
function sizeOf(sys, folders) {
  if (folders.length === 0) return 0;
  const { stdout, stderr } = sys.run("nice", ["-n", "19", "ionice", "-c", "3", "du", "-skxc", ...folders]);
  // du also fails when a file disappears meanwhile; its last line is then still the total.
  const total = /^(\d+)\t.*$/.exec(stdout.trimEnd().split("\n").at(-1) ?? "")?.[1];
  if (total === undefined) throw new DeployError(`du gagal: ${stderr.trim().slice(-300)}`);
  return Math.ceil(Number(total) / 1024);
}

/**
 * @typedef {object} DatabaseSizes
 * @property {number} mb of all together, with those they had before
 * @property {boolean} isComplete false = the server did not tell the size of one, so mb is too small
 * @property {Map<string, number>} bytes by id, of the database in use; missing = unknown, or not made here
 * @property {Record<string, number>} byUser bytes of every database that is known, by its user
 */

/** The size of a database is not known, so nobody can say what fits. The message is for people of both spaces. */
export class UnknownSizeError extends DeployError {
  /** @param {string} which databases */
  constructor(which) {
    super(
      `ukuran database ${which} tidak dapat dibaca, jadi belum dapat dipastikan bahwa jatah disk ruang tujuan cukup. Pengelola server dapat memastikan layanan database berjalan (sudo shiplite check), atau menghapus jatah disk ruang tujuan untuk sementara (sudo shiplite space limit <ruang> --no-limit), lalu pindahkan sekali lagi`,
    );
  }
}

/** @param {Iterable<number>} sizes in bytes */
const inMb = (sizes) => Math.ceil([...sizes].reduce((sum, bytes) => sum + bytes, 0) / MB);

/**
 * How much disk these databases use on this server. Without one that was made here no command runs.
 * @param {Context} ctx
 * @param {import("./databases.js").Database[]} databases
 * @param {(user: string) => number | undefined} [lastKnown] for one of which the server does not tell the size now
 * @returns {Promise<DatabaseSizes>}
 */
export async function databaseSizes(ctx, databases, lastKnown = () => undefined) {
  const made = databases.filter(({ origin }) => origin === "created");
  if (made.length === 0) return { mb: 0, isComplete: true, bytes: new Map(), byUser: {} };
  // Loaded only for a space with databases.
  const { databaseStats } = await import("./db-sql.js");
  const kept = made.flatMap(({ connection, previous, pending }) => [...(pending === null ? [connection] : []), ...previous.map((old) => old.connection)]);
  // Being made or removed: it may not be there, but counts when it is.
  const others = made.flatMap(({ connection, pending, switching = null }) => [...(pending === null ? [] : [connection]), ...(switching === null ? [] : [switching])]);
  const all = new Map([...others, ...kept].map((connection) => [connection.user, connection]));
  const stats = databaseStats(ctx, [...all.values()]);
  const isComplete = kept.every(({ user }) => stats.has(user));
  const byUser = Object.fromEntries(
    [...all.keys()].flatMap((user) => {
      const bytes = stats.get(user)?.bytes ?? (isComplete ? undefined : lastKnown(user));
      return bytes === undefined ? [] : [[user, bytes]];
    }),
  );
  return {
    mb: inMb(Object.values(byUser)),
    isComplete,
    bytes: new Map(made.flatMap(({ id, connection }) => (stats.has(connection.user) ? [/** @type {const} */ ([id, stats.get(connection.user)?.bytes ?? 0])] : []))),
    byUser,
  };
}

/** databaseSizes of a whole space; of a list that cannot be read, what was known. @param {Context} ctx @param {string} id @returns {Promise<DatabaseSizes>} */
async function sizesOfSpace(ctx, id) {
  const { paths } = ctx;
  const known = readDisk(paths, id)?.databases ?? {};
  // One that came along with an app was measured in the space that it left.
  const lastKnown = (/** @type {string} */ user) => known[user] ?? readSpaces(paths).map((space) => readDisk(paths, space.id)?.databases[user]).find((bytes) => bytes !== undefined);
  try {
    return await databaseSizes(ctx, readDatabases(spacePaths(paths, id)), lastKnown);
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
    return { mb: inMb(Object.values(known)), isComplete: false, bytes: new Map(), byUser: known };
  }
}

/**
 * Measure the disk use of a space and store it. Takes a second or more, so never while a page waits for the answer.
 * @param {Context} ctx
 * @param {string} id
 */
export async function measureDisk(ctx, id) {
  await measure(ctx, id);
}

/** @param {Context} ctx @param {string} id @returns {Promise<DatabaseSizes>} of the databases in it */
async function measure(ctx, id) {
  const { paths, sys } = ctx;
  requireSpace(paths, id);
  const folders = sizeOf(sys, foldersOf(paths, id));
  const databases = await sizesOfSpace(ctx, id);
  // A service that is down for a moment makes no room.
  if (!databases.isComplete) sys.log("! Ukuran sebagian database tidak dapat dibaca, jadi untuk database itu dipakai angka terakhir yang diketahui");
  requireSpace(paths, id); // removed meanwhile
  const { mb, byUser } = databases;
  const file = diskFile(paths, id);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ diskMb: folders + mb, ...(Object.keys(byUser).length > 0 && { databases: byUser }), at: sys.now().toISOString() })}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return databases;
}

/**
 * measureDisk after other work, which must not fail because of it.
 * @param {Context} ctx
 * @param {string} id
 */
export async function remeasureDisk(ctx, id) {
  if (id === PANEL_SPACE) return;
  try {
    await measureDisk(ctx, id);
  } catch (error) {
    ctx.sys.log(`! Pemakaian disk tidak dapat diukur: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Does an app of another space fit in the disk quota of this one, with its databases? The app is measured now.
 * @param {Context} ctx
 * @param {string} id
 * @param {string} app
 * @param {{ fresh: boolean, databases: DatabaseSizes }} opts fresh: measure the space too, else its last measurement counts (never measured = empty)
 * @returns {Promise<boolean>}
 * @throws {UnknownSizeError}
 * @throws {DeployError} one of them cannot be measured
 */
export async function fitsDisk(ctx, id, app, { fresh, databases }) {
  const { paths, sys } = ctx;
  const allowed = diskLimit(paths, id);
  if (allowed === undefined) return true;
  // Also of those that are there already: what is only known from before may have grown.
  if (!databases.isComplete) throw new UnknownSizeError("aplikasi ini");
  if (!(await (fresh ? measure(ctx, id) : sizesOfSpace(ctx, id))).isComplete) throw new UnknownSizeError("di ruang tujuan");
  return (readDisk(paths, id)?.diskMb ?? 0) + sizeOf(sys, [appPaths(paths, app).dir]) + databases.mb <= allowed;
}

/** @param {number} ms */
function ago(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "baru saja";
  if (minutes < 60) return `${minutes} menit yang lalu`;
  return minutes < 48 * 60 ? `${Math.floor(minutes / 60)} jam yang lalu` : `${Math.floor(minutes / (24 * 60))} hari yang lalu`;
}

/** Quota of a space; undefined = none. @param {PlatformPaths} paths @param {string} id */
function diskLimit(paths, id) {
  if (id === PANEL_SPACE) return undefined;
  requireSpace(paths, id);
  return readSpaces(paths).find((space) => space.id === id)?.limits?.diskMb;
}

/**
 * What the databases of before, which stay for some days, take of the quota. Nobody can remove them sooner.
 * @param {Context} ctx
 * @param {string} id
 * @param {Record<string, number>} bytes of the last measurement, by user
 * @returns {string | null} null = nothing, or the list cannot be read
 */
function previousUse({ paths, sys }, id, bytes) {
  let databases;
  try {
    databases = readDatabases(spacePaths(paths, id));
  } catch (error) {
    if (error instanceof DeployError) return null;
    throw error;
  }
  const previous = databases.filter(({ origin }) => origin === "created").flatMap((database) => database.previous).filter(({ connection }) => (bytes[connection.user] ?? 0) > 0);
  if (previous.length === 0) return null;
  const mb = inMb(new Map(previous.map(({ connection }) => [connection.user, bytes[connection.user] ?? 0])).values());
  const next = previous.map(({ until }) => Date.parse(until)).filter((until) => until > sys.now().getTime()).sort((a, b) => a - b)[0];
  // One that is past its time goes tonight, unless an app still has its variables.
  const when = next === undefined ? "yang dihapus otomatis malam hari jika tidak ada aplikasi yang memakainya lagi" : `yang berikutnya dihapus otomatis setelah ${new Date(next).toISOString().slice(0, 10)}`;
  return `${mb} MB di antaranya dipakai database sebelumnya, ${when}`;
}

/**
 * Why there is no room for new work, by the last measurement; null = there is. A space that was never measured has room.
 * @param {Context} ctx
 * @param {string} id
 */
function diskProblem(ctx, id) {
  const { paths, sys } = ctx;
  const allowed = diskLimit(paths, id);
  const disk = readDisk(paths, id);
  if (allowed === undefined || disk === null || disk.diskMb < allowed) return null;
  const age = ago(sys.now().getTime() - Date.parse(disk.at));
  const used = `jatah disk habis: terpakai ${disk.diskMb} MB dari jatah ${allowed} MB (diukur ${age})`;
  const what = `aplikasi beserta datanya${Object.keys(disk.databases).length > 0 ? ", database yang tidak dipakai lagi," : ""} atau berkas lama di folder data aplikasi`;
  const previous = previousUse(ctx, id, disk.databases);
  if (previous === null) return `${used}. Hapus ${what}, atau minta pengelola server menambah jatah, lalu coba lagi`;
  return `${used}. ${previous}. Sementara itu, pengelola server dapat menambah jatah. Anda juga dapat menghapus ${what}, lalu coba lagi`;
}

/**
 * Measure in a unit of its own, which outlives the caller and takes none of its time.
 * @param {Context} ctx
 * @param {string} id
 * @returns {boolean} false = it could not be started
 */
function startMeasuring({ paths, sys }, id) {
  const { status, stderr } = sys.run("systemd-run", ["--quiet", "--collect", `--unit=shiplite-measure-${id}`, "--", paths.shipliteBin, "space", "measure", id]);
  // One at a time for a space: the unit of an earlier request still runs.
  return status === 0 || /already loaded/.test(stderr);
}

/**
 * After a deployment, which must not wait for it or fail because of it. Until it is done the last measurement counts, but
 * only for a new app: a deployment and a restore measure first (requireDiskRoom).
 * @param {Context} ctx
 * @param {string} id
 */
export function measureSoon(ctx, id) {
  if (id === PANEL_SPACE) return;
  let started = false;
  try {
    started = startMeasuring(ctx, id);
  } catch {
    // reported below
  }
  if (!started) ctx.sys.log("! Pemakaian disk tidak dapat diukur sekarang; diukur lagi malam nanti");
}

/**
 * After a change of a database that was made here: measureSoon, but only when somebody looks at the use of this space.
 * @param {Context} ctx
 * @param {string} id
 */
export function measureAfterDatabase(ctx, id) {
  let isWatched = true;
  try {
    isWatched = diskLimit(ctx.paths, id) !== undefined || readDisk(ctx.paths, id) !== null;
  } catch {
    // The change itself worked; measureSoon reports what is wrong.
  }
  if (isWatched) measureSoon(ctx, id);
}

/**
 * Is there room for a new app? Asked while a page waits, so by the last measurement. A refusal starts a new one, because
 * nothing else notices that files were removed.
 * @param {Context} ctx
 * @param {string} id
 * @throws {DeployError} the use is 100% of the quota or more
 */
export function checkDiskQuota(ctx, id) {
  const problem = diskProblem(ctx, id);
  if (problem === null) return;
  throw new DeployError(startMeasuring(ctx, id) ? `${problem}. Pemakaian sedang diukur ulang; coba lagi sebentar lagi` : problem);
}

/**
 * After a command of an app, which may have removed files: a space without room is measured again. How the command ended
 * does not depend on it.
 * @param {Context} ctx
 * @param {string} id
 */
export function measureIfFull(ctx, id) {
  try {
    if (diskProblem(ctx, id) !== null) startMeasuring(ctx, id);
  } catch (error) {
    ctx.sys.log(`! Pemakaian disk tidak dapat diukur: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Is there room for a deployment or a restore? Always measured first: apps write files between two measurements. A space
 * without a quota is not measured. When du fails, the last measurement decides.
 * @param {Context} ctx
 * @param {string} id
 * @throws {DeployError} the use is 100% of the quota or more
 */
export async function requireDiskRoom(ctx, id) {
  if (diskLimit(ctx.paths, id) === undefined) return;
  await remeasureDisk(ctx, id);
  const problem = diskProblem(ctx, id);
  if (problem !== null) throw new DeployError(problem);
}
