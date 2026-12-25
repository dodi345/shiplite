// @ts-check
// Freezing, unfreezing and removing a space.
//
// Freezing is an emergency brake, so it waits for nothing before everything has stopped. `frozen` in spaces.json comes
// first: from then on whatever starts something in the space is refused, also in the middle of a deployment
// (requireActive). Then freeze.json in the space's state folder gets what is enabled and running of every app; an app that
// is in there is never written again, so freezing twice, or after an interruption, does not lose it. Then the whole slice
// stops, with running commands and deployments. Only the rest needs the lock of an app: no start at boot, and the page of
// a frozen space. Unfreezing takes an app out of freeze.json when it has its state back; the space is active again only
// when all of them have.
//
// A removal freezes, makes the last backups, and only then writes `removing` with the names it may delete. The entry in
// spaces.json is the last thing to go, so every step before it can be repeated.
//
// The log and the error of these jobs are read by every manager: names of apps and results only. Causes go to `report`,
// the journal. Locks: app → backup → list of spaces.
import fs from "node:fs";
import path from "node:path";
import { purgeLeftover, removeApp } from "./app-admin.js";
import { isSqlite } from "./app-files.js";
import { backupPlan, readBackupConfig, runSpaceBackup, withBackupLock } from "./backup.js";
import { readDatabases } from "./databases.js";
import { pruneInterrupted, removeDatabase, sharedOfSpace } from "./db-admin.js";
import { applyCaddy, restartUnlocked, withAppLock, writeOrRemove } from "./deploy.js";
import { freeSpaceModes } from "./dns-modes.js";
import { appComment } from "./dns.js";
import { checkEnvFile } from "./envfile.js";
import { DeployError } from "./errors.js";
import { removeRepoSecrets } from "./github-setup.js";
import { oneLine } from "./github.js";
import { LockBusyError, lockHolder } from "./lock.js";
import { isService } from "./manifest.js";
import { appPaths, isRegistered, listAppNames, movingFrom, readActiveManifest, readAppOrigin, readSetupRecord } from "./registry.js";
import { renderCaddySite, renderFrozenSite } from "./render.js";
import { trySyncSpaceUnits, unitsInSlice } from "./space-units.js";
import {
  appsOf,
  appsWithoutSpace,
  dropSpace,
  inSpace,
  leftFolders,
  MAIN_SPACE,
  ownerOf,
  PANEL_SPACE,
  readSpaces,
  removingApps,
  setFrozen,
  sliceName,
  spacePaths,
  startRemoving,
} from "./spaces.js";
import { must } from "./system.js";
import { installedWorkers, workerUnit } from "./workers.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {import("./registry.js").AppPaths} AppPaths */
/** @typedef {import("./registry.js").AppRepo} AppRepo */
/** @typedef {import("./space-admin.js").Context & import("./backup.js").BackupContext & { workerStableMs?: number }} Context */
/** @typedef {"freeze" | "unfreeze" | "remove"} SpaceWork */
/** Units of one app, as they were before the space was frozen. @typedef {Record<string, { enabled: boolean, running: boolean }>} Units */
/** @typedef {{ complete: boolean, apps: Record<string, Units> }} FreezeRecord complete: every app is stopped */
/**
 * @typedef {object} Options
 * @property {(cause: string) => void} [report] what the job log must not have; default: the log
 * @property {boolean} [withoutBackup] remove: delete also what has no last backup
 * @property {(repo: AppRepo, names: string[]) => void} [audit] remove: these secrets are about to be deleted
 * @property {(id: string) => void} [forgetJobs] remove: delete the records and logs of the jobs of the space
 */

/** Another job cannot run beside these, so what holds a lock is a deployment over SSH or the nightly backup. */
const WAIT_MS = 600_000;

/** A sentence that every manager may read; `neutrally` adds what has happened and what to do. */
class SpaceWorkError extends DeployError {}
/** Refused before anything was done. */
class SpaceRefusal extends DeployError {}
/** The app is stopped; only its site could not be replaced. */
class SiteError extends DeployError {}

/** @param {unknown} error */
const messageOf = (error) => oneLine(error instanceof Error ? error.message : String(error));

/** @param {{ name: string }[]} databases */
const databasesLeft = (databases) =>
  `Ruang ini masih memiliki database yang tidak dapat dihapus oleh Shiplite: ${list(databases.map(({ name }) => name))}. Minta anggota ruang ini menghapus atau melupakannya di halaman Database, lalu hapus ruang ini sekali lagi.`;

/** The server refused to drop these, so only a member can decide about them. @param {PlatformPaths} paths @param {string} id */
const keptDatabases = (paths, id) => readDatabases(spacePaths(paths, id)).filter(({ pending }) => pending !== null && pending.kept !== undefined);

/** @param {string[]} names */
const list = (names) => [...new Set(names)].sort().join(", ");

/**
 * May this space be frozen, unfrozen or removed?
 * @param {PlatformPaths} paths
 * @param {SpaceWork} work
 * @param {string} id
 * @returns {string} the name of the space
 * @throws {DeployError}
 */
export function checkSpaceWork(paths, work, id) {
  if (id === MAIN_SPACE || id === PANEL_SPACE) throw new SpaceRefusal("Ruang utama tidak dapat dibekukan atau dihapus.");
  const space = readSpaces(paths).find((item) => item.id === id);
  if (space === undefined) throw new SpaceRefusal("Ruang tidak ditemukan.");
  if (work === "unfreeze") {
    if (!space.frozen) throw new SpaceRefusal("Ruang ini tidak dibekukan.");
    if (removingApps(paths, id) !== null) throw new SpaceRefusal("Penghapusan ruang ini sudah dimulai, jadi ruang ini tidak dapat dicairkan. Hapus ruang ini sekali lagi untuk menyelesaikannya.");
  }
  const databases = work === "remove" ? keptDatabases(paths, id) : [];
  if (databases.length > 0) throw new SpaceRefusal(databasesLeft(databases));
  return space.name;
}

/**
 * What a job that failed has done, and what to do now.
 * @param {PlatformPaths} paths
 * @param {SpaceWork} work
 * @param {string} id
 */
function outcome(paths, work, id) {
  const space = readSpaces(paths).find((item) => item.id === id);
  if (space === undefined) return "Ruang ini sudah dihapus.";
  const { frozen } = space;
  if (work === "remove") {
    if (removingApps(paths, id) !== null) return "Penghapusan sudah dimulai, jadi sebagian data mungkin sudah dihapus. Hapus ruang ini sekali lagi untuk menyelesaikannya.";
    return `Tidak ada yang dihapus${frozen ? ", dan ruang ini sekarang dibekukan" : ""}.`;
  }
  if (work === "freeze") return `Tidak ada yang dihapus. ${frozen ? "Pembekuan belum selesai; bekukan ruang ini sekali lagi." : "Ruang ini belum dibekukan; coba lagi nanti."}`;
  return `Tidak ada yang dihapus.${frozen ? " Ruang ini masih dibekukan; cairkan sekali lagi." : ""}`;
}

/**
 * outcome for work that was cut off (time limit, shutdown), so without an error of its own.
 * @param {PlatformPaths} paths
 * @param {SpaceWork} work
 * @param {string} id
 */
export function cutOff(paths, work, id) {
  const text = outcome(paths, work, id);
  return work === "remove" && text.startsWith("Tidak ada") ? `${text} Hapus ruang ini sekali lagi untuk melanjutkannya.` : text;
}

/**
 * Run the work so that its error is in words for managers.
 * @param {Context} ctx
 * @param {SpaceWork} work
 * @param {string} id
 * @param {Options} opts
 * @param {(hidden: Context) => Promise<void>} run hidden: its log goes to the journal
 */
async function neutrally(ctx, work, id, { report = ctx.sys.log }, run) {
  try {
    checkSpaceWork(ctx.paths, work, id);
    await run({ ...ctx, sys: { ...ctx.sys, log: report } });
  } catch (error) {
    if (error instanceof SpaceRefusal) throw error;
    report(messageOf(error));
    let text = "Pekerjaan ini terhenti karena ada masalah di server; penyebabnya tercatat di log sistem (journalctl).";
    if (error instanceof SpaceWorkError) text = error.message;
    else if (error instanceof LockBusyError) text = `Server masih mengerjakan hal lain: ${error.message}.`;
    let result = "";
    try {
      result = ` ${outcome(ctx.paths, work, id)}`;
    } catch (second) {
      report(messageOf(second)); // the list of spaces cannot be read
    }
    throw new DeployError(`${text}${result}`);
  }
}

// ---- What ran before ----------------------------------------------------------------------

/** @param {PlatformPaths} paths @param {string} id */
const recordFile = (paths, id) => path.join(paths.spacesState, id, "freeze.json");

/** @param {PlatformPaths} paths @param {string} id @returns {FreezeRecord | null} null = nothing was stopped yet */
function readRecord(paths, id) {
  let text;
  try {
    text = fs.readFileSync(recordFile(paths, id), "utf8");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return null;
    throw error;
  }
  /** @type {any} */
  let raw = null;
  try {
    raw = JSON.parse(text);
  } catch {
    // reported below
  }
  if (typeof raw?.complete !== "boolean" || typeof raw.apps !== "object" || raw.apps === null) {
    throw new DeployError(`catatan pembekuan rusak: ${recordFile(paths, id)}; perbaiki isinya`);
  }
  return raw;
}

/** @param {PlatformPaths} paths @param {string} id @param {FreezeRecord} record */
function writeRecord(paths, id, record) {
  const file = recordFile(paths, id);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** @param {FreezeRecord | null} record @param {string} app @returns {Units | null} */
const unitsIn = (record, app) => (record !== null && Object.hasOwn(record.apps, app) ? (record.apps[app] ?? null) : null);

/**
 * The units of an app that was stopped by freezing this space; null = it was not. An app that moves out stays in the
 * record: no app can come in before the space is unfrozen, and then the record goes.
 * @param {PlatformPaths} paths
 * @param {string} id
 * @param {string} app
 */
export const stoppedUnits = (paths, id, app) => unitsIn(readRecord(paths, id), app);

/** This app has its state back. @param {PlatformPaths} paths @param {string} id @param {string} app */
function forgetStopped(paths, id, app) {
  const record = readRecord(paths, id);
  if (record === null || unitsIn(record, app) === null) return;
  const { [app]: _done, ...apps } = record.apps;
  writeRecord(paths, id, { ...record, apps });
}

/**
 * Work on a frozen space that stopped halfway, for `periksa`. A frozen space of which every app is stopped is normal.
 * @param {PlatformPaths} paths
 * @param {string} id
 * @returns {"freeze" | "remove" | null} freeze: or unfreeze; both can be run again
 */
export function unfinishedWork(paths, id) {
  if (readSpaces(paths).find((space) => space.id === id)?.frozen !== true) return null;
  if (removingApps(paths, id) !== null) return "remove";
  return readRecord(paths, id)?.complete === true ? null : "freeze";
}

/** @param {System} sys @param {string} unit */
function unitState(sys, unit) {
  const ask = (/** @type {string} */ question) => sys.run("systemctl", [question, unit]).stdout.trim();
  const active = ask("is-active");
  const enabled = ask("is-enabled");
  // Not knowing is not the same as not running: the unit would stay down after unfreezing.
  if (active === "" || enabled === "") throw new DeployError(`systemd tidak menjawab tentang ${unit}`);
  // deactivating: a restart is under way.
  return { enabled: enabled === "enabled", running: ["active", "activating", "reloading", "deactivating"].includes(active) };
}

/**
 * Replace the site of an app. When Caddy does not take it, the old one is put back: a file it refuses would stop every
 * later change of any site.
 * @param {Context} ctx
 * @param {AppPaths} app
 * @param {string | null} site
 */
function putSite({ paths, sys }, app, site) {
  const before = fs.existsSync(app.site) ? fs.readFileSync(app.site, "utf8") : null;
  try {
    applyCaddy({ paths, sys, app }, site);
  } catch (error) {
    writeOrRemove(app.site, before);
    throw error;
  }
}

/**
 * Give an app back its units at boot and its site, without starting anything. The caller holds the lock of the app.
 * @param {Context} ctx
 * @param {string} name
 * @param {Units} units
 */
export function thawApp(ctx, name, units) {
  for (const [unit, { enabled }] of Object.entries(units)) if (enabled) must(ctx.sys.run, "systemctl", ["enable", "--quiet", unit]);
  const app = appPaths(ctx.paths, name);
  const manifest = readActiveManifest(ctx.paths, name);
  // Unreadable: a deployment writes the site.
  if (manifest !== null) putSite(ctx, app, renderCaddySite(manifest, app.current));
}

// ---- Freeze -------------------------------------------------------------------------------

/** The service and the installed workers of an app. @param {PlatformPaths} paths @param {string} name */
const unitsOf = (paths, name) => [...installedWorkers(paths, name).map((worker) => workerUnit(name, worker)), appPaths(paths, name).unit];

/**
 * Write down what every app has now, before anything stops. Needs no lock: what is in the record is not written again.
 * @param {Context} ctx
 * @param {string} id
 * @returns {string[]} apps whose state cannot be read; they must not be stopped yet
 */
function remember({ paths, sys }, id) {
  const record = readRecord(paths, id) ?? { complete: false, apps: {} };
  const apps = { ...record.apps };
  /** @type {string[]} */
  const unknown = [];
  for (const name of appsOf(paths, id)) {
    if (unitsIn(record, name) !== null) continue;
    // A deployment or a restore stops an app for a while: what starts at boot then counts as running.
    const busy = lockHolder(appPaths(paths, name).lock) !== null;
    try {
      const units = unitsOf(paths, name).map((unit) => /** @type {const} */ ([unit, unitState(sys, unit)]));
      apps[name] = Object.fromEntries(units.map(([unit, { enabled, running }]) => [unit, { enabled, running: running || (busy && enabled) }]));
    } catch (error) {
      sys.log(`${name}: ${messageOf(error)}`);
      unknown.push(name);
    }
  }
  writeRecord(paths, id, { ...record, apps });
  return unknown;
}

/**
 * Stop everything that runs in the slice of a space, commands and deployments too, and the apps that are not in it (yet).
 * @param {Context} ctx
 * @param {string} id
 * @param {string[]} unknown apps that must not be stopped
 * @returns {boolean} false = systemd did not do it
 */
function stopAll({ paths, sys }, id, unknown) {
  // An app that left without being restarted still runs in this slice, but it is an app of another space.
  const spared = [...unknown, ...leaving(paths, id)].flatMap((name) => unitsOf(paths, name));
  const slice = spared.length === 0 ? [sliceName(id)] : unitsInSlice(paths, id).filter((unit) => !spared.includes(unit));
  const record = readRecord(paths, id);
  const known = appsOf(paths, id).flatMap((name) => Object.entries(unitsIn(record, name) ?? {}));
  const units = known.filter(([unit, { running }]) => running && !spared.includes(unit)).map(([unit]) => unit);
  const all = [...new Set([...slice, ...units])];
  if (all.length === 0) return true;
  const { status, stderr } = sys.run("systemctl", ["stop", ...all]);
  if (status !== 0) sys.log(`${all.join(" ")}: ${oneLine(stderr)}`);
  return status === 0;
}

/**
 * Keep one app stopped, also after a reboot, and show the page of a frozen space. The caller holds its lock.
 * @param {Context} ctx
 * @param {string} id
 * @param {string} name
 * @throws {SiteError} only the page is not there
 */
function stopApp(ctx, id, name) {
  const { paths, sys } = ctx;
  const app = appPaths(paths, name);
  const record = readRecord(paths, id) ?? { complete: false, apps: {} };
  const known = unitsIn(record, name) ?? {};
  const manifest = readActiveManifest(paths, name);
  // A deployment may have been undone or finished since, so the record can be about the units of another version. Only
  // those of the current one count; there is none when the first deployment was stopped. What a deployment has put in
  // place is enabled, and would run now. Once the freeze was complete there are no deployments, so the record is right.
  const deployed = fs.lstatSync(app.current, { throwIfNoEntry: false }) !== undefined;
  const before = (/** @type {string} */ unit) => {
    if (!deployed || (unit === app.unit && manifest !== null && !isService(manifest))) return { enabled: false, running: false };
    const then = known[unit];
    if (then !== undefined && (then.enabled || record.complete)) return then;
    const now = unitState(sys, unit);
    return now.enabled ? { enabled: true, running: true } : (then ?? now);
  };
  const units = Object.fromEntries(unitsOf(paths, name).map((unit) => [unit, before(unit)]));
  if (JSON.stringify(units) !== JSON.stringify(known)) writeRecord(paths, id, { ...record, apps: { ...record.apps, [name]: units } });

  /** @type {string[]} */
  const failed = [];
  for (const [unit, { enabled, running }] of Object.entries(units)) {
    try {
      const now = enabled || running ? { enabled, running } : unitState(sys, unit);
      if (now.enabled || now.running) must(sys.run, "systemctl", ["disable", "--now", "--quiet", unit]);
    } catch (error) {
      failed.push(messageOf(error)); // the others can still be done
    }
  }
  if (failed.length > 0) throw new DeployError(failed.join("; "));
  // Without a readable deploy.json its domains are unknown; then nothing is served at all.
  try {
    putSite(ctx, app, manifest === null ? null : renderFrozenSite(manifest));
  } catch (error) {
    throw new SiteError(messageOf(error));
  }
}

/**
 * Apps of this space whose move to it was not finished. They belong to it, so they are frozen with it, but are never
 * deleted with it; a frozen space cannot finish the move.
 * @param {PlatformPaths} paths
 * @param {string} id
 */
const arriving = (paths, id) => appsOf(paths, id).filter((app) => movingFrom(paths, app) !== null);

/** Apps that belong to another space already, but whose move out of this one was not finished. @param {PlatformPaths} paths @param {string} id */
const leaving = (paths, id) => listAppNames(paths).filter((app) => movingFrom(paths, app) === id && ownerOf(paths, app) !== id);

/** @param {string[]} apps */
const moveFirst = (apps) => new SpaceWorkError(`Pemindahan aplikasi ${list(apps)} belum selesai. Jalankan pemindahan itu sekali lagi, atau deploy ulang aplikasinya.`);

/** @param {Context} ctx @param {Context} hidden @param {string} id */
async function freeze(ctx, hidden, id) {
  const { paths, sys } = ctx;
  await setFrozen(ctx, id, true, () => {});
  const unknown = remember(hidden, id);
  const inSlice = unitsInSlice(paths, id);
  const unclear = appsWithoutSpace(paths).map(({ app }) => app).filter((app) => unitsOf(paths, app).some((unit) => inSlice.includes(unit)));
  const stopped = stopAll(hidden, id, unknown);

  /** @type {string[]} */
  const running = [];
  /** @type {string[]} */
  const unfinished = [];
  /** @type {string[]} */
  const noPage = [];
  // Together: one app that is busy does not hold up the others, and the waits do not add up.
  await Promise.all(
    appsOf(paths, id).map(async (name) => {
      try {
        await withAppLock({ ...hidden, space: id }, name, "space", WAIT_MS, async () => stopApp(hidden, id, name));
        sys.log(`✓ ${name} dihentikan`);
      } catch (error) {
        if (!isRegistered(paths, name)) return; // removed meanwhile
        hidden.sys.log(`${name}: ${messageOf(error)}`);
        if (error instanceof SiteError) {
          sys.log(`✗ ${name} sudah berhenti, tetapi halaman pemberitahuannya belum terpasang`);
          noPage.push(name);
        } else if (stopped && !unknown.includes(name)) {
          sys.log(`✗ ${name} sudah berhenti, tetapi pembekuannya belum selesai`);
          unfinished.push(name);
        } else {
          sys.log(`✗ ${name} belum dapat dihentikan`);
          running.push(name);
        }
      }
    }),
  );
  if (unclear.length > 0) {
    sys.log(`! Yang ikut berhenti: ${list(unclear)}. Ruang pemiliknya tidak dapat ditentukan, jadi pencairan tidak menjalankannya lagi. Perbaiki di server (sudo shiplite periksa), lalu mulai ulang.`);
  }
  for (const name of arriving(paths, id)) sys.log(`! Pemindahan aplikasi ${name} ke ruang ini belum selesai. Setelah ruang ini dicairkan, jalankan pemindahan itu sekali lagi.`);

  /** @type {string[]} */
  const problems = [];
  if (running.length > 0) problems.push(`Aplikasi ini belum dapat dihentikan: ${list(running)}.`);
  if (unfinished.length > 0) problems.push(`Aplikasi ini sudah berhenti, tetapi masih dikerjakan hal lain atau dapat menyala lagi setelah server dimulai ulang: ${list(unfinished)}.`);
  if (noPage.length > 0) problems.push(`Aplikasi ini sudah berhenti, tetapi halaman pemberitahuannya belum terpasang: ${list(noPage)}.`);
  // Once more, for a command that was just starting when the slice stopped.
  if (!stopAll(hidden, id, unknown) && running.length === 0) problems.push("Sebagian proses di ruang ini belum dapat dihentikan.");
  if (problems.length > 0) throw new SpaceWorkError(problems.join(" "));
  writeRecord(paths, id, { apps: {}, ...readRecord(paths, id), complete: true });
}

/**
 * Stop every app of a space, and refuse new work in it. Data, connections and backups stay.
 * @param {Context} ctx
 * @param {string} id
 * @param {Options} [opts]
 */
export async function freezeSpace(ctx, id, opts = {}) {
  await neutrally(ctx, "freeze", id, opts, async (hidden) => {
    await freeze(ctx, hidden, id);
    ctx.sys.log("✓ Ruang dibekukan. Data, sambungan, dan cadangannya tetap ada.");
  });
}

// ---- Unfreeze -----------------------------------------------------------------------------

/**
 * Start what ran before. The caller holds the lock of the app.
 * @param {Context} ctx
 * @param {string} name
 * @param {Units} units
 */
async function startAgain(ctx, name, units) {
  const running = Object.keys(units).filter((unit) => units[unit]?.running);
  if (running.length === 0) return;
  try {
    await restartUnlocked({ ...ctx, name, units: running });
  } catch (error) {
    // Its workers may work without it.
    const workers = running.filter((unit) => unit !== appPaths(ctx.paths, name).unit);
    if (workers.length > 0) ctx.sys.run("systemctl", ["start", ...workers]);
    throw error;
  }
}

/**
 * Give every app back what it had before the space was frozen.
 * @param {Context} ctx
 * @param {string} id
 * @param {Options} [opts]
 * @throws {DeployError} also when the space is active again but an app does not run
 */
export async function unfreezeSpace(ctx, id, opts = {}) {
  await neutrally(ctx, "unfreeze", id, opts, async (hidden) => {
    const { paths, sys } = ctx;
    const record = readRecord(paths, id);
    // What they had is only in this record, which goes at the end.
    const moving = leaving(paths, id).filter((name) => unitsIn(record, name) !== null);
    if (moving.length > 0) throw moveFirst(moving);
    // An app whose move here was not finished may still have the slice it left in its files.
    if (arriving(paths, id).length > 0) await trySyncSpaceUnits(hidden);
    if (record !== null) writeRecord(paths, id, { ...record, complete: false });
    /** @type {string[]} */
    const stuck = [];
    /** @type {string[]} */
    const ill = [];
    for (const name of appsOf(paths, id)) {
      const units = unitsIn(record, name);
      if (units === null) continue; // it was never stopped, or has its state back
      try {
        await withAppLock({ ...hidden, space: id }, name, "space", WAIT_MS, async () => {
          thawApp(hidden, name, units);
          const problem = await startAgain(hidden, name, units).then(() => null, messageOf);
          forgetStopped(paths, id, name);
          if (problem === null) return sys.log(`✓ ${name} dicairkan`);
          hidden.sys.log(`${name}: ${problem}`);
          sys.log(`✗ ${name} gagal dijalankan`);
          ill.push(name);
        });
      } catch (error) {
        if (!isRegistered(paths, name)) continue; // removed meanwhile
        hidden.sys.log(`${name}: ${messageOf(error)}`);
        sys.log(`✗ ${name} belum dapat dicairkan`);
        stuck.push(name);
      }
    }
    if (stuck.length > 0) throw new SpaceWorkError(`Aplikasi ini belum dapat dicairkan: ${list(stuck)}.`);
    fs.rmSync(recordFile(paths, id), { force: true });
    await setFrozen(ctx, id, false, () => {});
    if (ill.length > 0) throw new SpaceWorkError(`Ruang ini sudah aktif lagi, tetapi aplikasi ini gagal dijalankan: ${list(ill)}. Periksa lognya, lalu mulai ulang atau deploy ulang aplikasinya.`);
    sys.log("✓ Ruang aktif lagi.");
  });
}

// ---- Remove -------------------------------------------------------------------------------

/** Its databases go last, so one that has to stay is found before the apps are deleted. @param {Context} hidden @param {string} id */
async function refuseUsedElsewhere(hidden, id) {
  const shared = await sharedOfSpace(inSpace(hidden, id));
  if (shared === null) return;
  hidden.sys.log(messageOf(shared.cause));
  throw new SpaceWorkError(`Database "${oneLine(shared.name)}" masih dipakai lewat koneksi lain atau oleh aplikasi lain di server ini, atau hal itu tidak dapat dipastikan; penyebabnya tercatat di log sistem (journalctl). Lupakan koneksi itu dahulu di halaman Database, atau minta pengelola server memeriksanya.`);
}

/**
 * Refuse a removal while it is not certain what belongs to the space.
 * @param {PlatformPaths} paths
 * @param {string} id
 */
function refuseUnclear(paths, id) {
  const databases = keptDatabases(paths, id);
  if (databases.length > 0) throw new SpaceWorkError(databasesLeft(databases));
  const folders = leftFolders(paths).filter(({ space, aside }) => space === null && !aside);
  const unclear = [...appsWithoutSpace(paths).map(({ app }) => app), ...folders.map(({ name }) => name)];
  if (unclear.length > 0) throw new SpaceWorkError(`Ruang pemilik ${list(unclear)} tidak dapat ditentukan. Perbaiki dahulu di server (sudo shiplite periksa).`);
  const moving = leaving(paths, id);
  if (moving.length > 0) throw moveFirst(moving);
  const arrived = arriving(paths, id);
  if (arrived.length > 0) {
    const first = readSpaces(paths).find((space) => space.id === id)?.frozen ? "Cairkan ruang ini, lalu jalankan" : "Jalankan";
    throw new SpaceWorkError(`Pemindahan aplikasi ${list(arrived)} ke ruang ini belum selesai. ${first} pemindahan itu sekali lagi, atau pindahkan aplikasinya ke ruang lain.`);
  }
}

/**
 * What the active version of an app puts in shared/ by itself and makes again when it is gone. Everything else counts as
 * data, and so does all of it when there is no version. .frankenphp: the settings and state of FrankenPHP, before 0.6.1.
 * storage/…: compiled views, cache, logins and logs of Laravel, on the condition on which the engine makes these folders
 * (prepareRelease), also when they are shared one by one; not storage/app, which has uploads.
 * @param {PlatformPaths} paths
 * @param {string} name
 */
function madeAgain(paths, name) {
  const manifest = readActiveManifest(paths, name);
  if (manifest?.type !== "php") return [];
  const laravel = fs.lstatSync(path.join(appPaths(paths, name).current, "artisan"), { throwIfNoEntry: false })?.isFile();
  const made = laravel ? ["storage/framework/views", "storage/framework/cache", "storage/framework/sessions", "storage/logs"] : [];
  return [".frankenphp", ...made.filter((folder) => manifest.shared.some((shared) => `${folder}/`.startsWith(`${shared}/`)))];
}

/** @param {string} file a regular file; one that cannot be opened (a name that is not UTF-8) may be a database */
function isDatabase(file) {
  try {
    return isSqlite(file);
  } catch {
    return true;
  }
}

/**
 * What an app holds that a backup does not have, in words for managers.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {import("./backup.js").Captured} [captured] default: there is no backup
 * @returns {string[]} [] = nothing would be lost
 */
function notSaved(paths, name, captured = { files: [], env: false, whole: true }) {
  const { shared, env } = appPaths(paths, name);
  if (!fs.existsSync(shared)) return [];
  const made = madeAgain(paths, name);
  const within = (/** @type {string} */ inside, /** @type {string[]} */ parts) => parts.some((part) => `${inside}/`.startsWith(`${part.replace(/\/+$/, "")}/`));
  let variables = false;
  let files = !captured.whole;
  for (const entry of fs.readdirSync(shared, { withFileTypes: true, recursive: true })) {
    // Neither holds anything by itself. A link is not followed, and counts.
    if (entry.isDirectory() || entry.isSocket() || entry.isFIFO()) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (file === env && entry.isFile()) {
      const { keys, problems } = checkEnvFile(fs.readFileSync(env, "utf8"));
      variables = !captured.env && keys.length + problems.length > 0;
    } else {
      const inside = path.relative(shared, file);
      // A database is somebody's data wherever it is.
      files ||= !within(inside, captured.files) && !(within(inside, made) && !(entry.isFile() && isDatabase(file)));
    }
  }
  return [...(files ? ["berkas yang tidak termasuk cadangan"] : []), ...(variables ? ["variabel"] : [])];
}

const OR_WITHOUT = "atau pilih menghapus tanpa cadangan terakhir.";

/**
 * The last backup of every app and of every database that was made here, to the space's own storage.
 * @param {Context} hidden
 * @param {string} id
 * @param {string[]} left folders of apps that were removed without their data
 * @throws {SpaceWorkError} something would be lost
 */
async function lastBackup(hidden, id, left) {
  const { paths } = hidden;
  const own = inSpace(hidden, id);
  // A removal that stopped halfway leaves folders too; it was decided then that those may go.
  const decided = removingApps(paths, id) ?? [];
  const unsaved = left.filter((name) => !decided.includes(name) && notSaved(paths, name).length > 0);
  if (unsaved.length > 0) {
    throw new SpaceWorkError(`Aplikasi ini sudah dihapus tetapi datanya masih disimpan, dan data itu tidak dapat dicadangkan lagi: ${list(unsaved)}. Salin dahulu datanya, ${OR_WITHOUT}`);
  }
  const names = appsOf(paths, id);
  // One that its user removed already had its last backup, or was not to have one.
  const databases = readDatabases(own.paths).filter(({ origin, pending }) => origin === "created" && pending?.removing !== true);
  if (databases.length === 0 && !names.some((name) => backupPlan(paths, name, { includeEnv: true }) !== null || notSaved(paths, name).length > 0)) return;
  if (readBackupConfig(own.paths) === null) {
    throw new SpaceWorkError(`Penyimpanan cadangan ruang ini belum diatur, jadi cadangan terakhir tidak dapat dibuat. Hubungkan penyimpanannya, ${OR_WITHOUT}`);
  }
  const { apps: results, databases: saved, problem } = await runSpaceBackup(own, { waitMs: WAIT_MS, everything: true });
  if (problem !== null) hidden.sys.log(problem);
  const lost = names.flatMap((name) => {
    const result = Object.hasOwn(results, name) ? results[name] : undefined; // none: deploy.json names nothing to back up
    const reasons = result?.ok === false ? ["pencadangan gagal"] : notSaved(paths, name, result?.captured);
    return reasons.length === 0 ? [] : [`${name} (${reasons.join(", ")})`];
  });
  for (const database of databases) if (saved[database.id]?.ok !== true) lost.push(`database ${database.name} (pencadangan gagal)`);
  if (lost.length > 0) throw new SpaceWorkError(`Cadangan terakhir gagal atau tidak memuat semua data: ${list(lost)}. Periksa penyimpanan, isian "backup" di deploy.json, dan pengaturan cadangannya, ${OR_WITHOUT}`);
}

/**
 * @param {Context} ctx
 * @param {Context} hidden
 * @param {string} id
 * @param {string} name
 * @param {Options} opts
 */
async function removeOne({ sys }, hidden, id, name, { audit }) {
  const { paths } = hidden;
  const own = { ...inSpace(hidden, id), space: id };
  const { repo } = readAppOrigin(paths, name);
  const stored = repo === null ? [] : readSetupRecord(paths, name, repo.id).stored;
  const { dnsLeft } = await removeApp(own, name, { purge: true });
  sys.log(`✓ ${name} beserta datanya dihapus`);
  // They may be in use by another server, so the advice is not to delete them blindly.
  if (dnsLeft) sys.log(`! Record DNS aplikasi ${name} belum dihapus. Jika tidak dipakai server lain, hapus sendiri di akun Cloudflare ruang ini: record dengan komentar "${appComment(name)}".`);
  if (repo === null || stored.length === 0) return;
  try {
    await removeRepoSecrets(own, repo, stored, audit);
  } catch (error) {
    hidden.sys.log(`${name}: ${messageOf(error)}`);
    sys.log(`! Secret DEPLOY_* di repositori aplikasi ${name} tidak dapat dihapus. Kuncinya sudah tidak berlaku; hapus secret itu di GitHub.`);
  }
}

/**
 * Delete a space with its apps, their data, and everything stored for it. What is outside the server stays.
 * @param {Context} ctx
 * @param {string} id
 * @param {Options} [opts]
 */
export async function removeSpace(ctx, id, opts = {}) {
  await neutrally(ctx, "remove", id, opts, async (hidden) => {
    const { paths, sys } = ctx;
    await pruneInterrupted(inSpace(hidden, id));
    refuseUnclear(paths, id);
    await refuseUsedElsewhere(hidden, id);
    await freeze(ctx, hidden, id);

    const left = leftFolders(paths).filter(({ space }) => space === id);
    if (!opts.withoutBackup) {
      await lastBackup(hidden, id, left.filter(({ aside }) => !aside).map(({ name }) => name));
      sys.log("✓ Cadangan terakhir selesai");
    }
    await refuseUsedElsewhere(hidden, id); // the last backup can take hours
    // From here on data is deleted. What decided about it is asked once more in the lock.
    await startRemoving(ctx, id, [...appsOf(paths, id), ...left.map(({ name }) => name)], () => refuseUnclear(paths, id));

    /** @type {string[]} */
    const failed = [];
    const attempt = async (/** @type {string} */ name, /** @type {() => Promise<void>} */ work) => {
      try {
        await work();
      } catch (error) {
        hidden.sys.log(`${name}: ${messageOf(error)}`);
        sys.log(`✗ ${name} belum terhapus seluruhnya`);
        failed.push(name);
      }
    };
    for (const name of appsOf(paths, id)) await attempt(name, () => removeOne(ctx, hidden, id, name, opts));
    // Also what an earlier attempt left behind: a folder, or only the system user.
    for (const name of removingApps(paths, id) ?? []) await attempt(name, () => purgeLeftover(hidden, name, id));
    if (failed.length > 0) throw new SpaceWorkError(`Aplikasi ini belum terhapus seluruhnya: ${list(failed)}.`);
    // After the apps, which are linked to them. A connected one only leaves the list, and goes first: it can be another
    // record of one that was made here, which then is not dropped.
    const databases = readDatabases(spacePaths(paths, id)).sort((a, b) => Number(a.origin === "created") - Number(b.origin === "created"));
    for (const { id: database, name, origin } of databases) {
      await attempt(`database ${name}`, async () => {
        await removeDatabase(inSpace(hidden, id), { id: database, name });
        sys.log(origin === "created" ? `✓ database ${name} beserta isinya dihapus` : `✓ database ${name} dikeluarkan dari daftar; isinya tidak dihapus`);
      });
    }
    if (failed.length > 0) throw new SpaceWorkError(`Database ini belum terhapus: ${list(failed.map((name) => name.replace(/^database /, "")))}. Pastikan layanan database berjalan. Database yang juga dipakai lewat koneksi lain di server ini baru terhapus setelah koneksi itu dilupakan.`);

    const clear = () => {
      for (const dir of [paths.spacesDir, paths.spacesState]) fs.rmSync(path.join(dir, id), { recursive: true, force: true });
    };
    // The nightly backup may be using the storage of this space.
    await withBackupLock(hidden, "move", WAIT_MS, async () => {
      // Made while the space was being frozen. Its record is all that is known about it.
      const late = readDatabases(spacePaths(paths, id));
      if (late.length > 0) throw new SpaceWorkError(databasesLeft(late));
      await freeSpaceModes(hidden, id);
      opts.forgetJobs?.(id);
      clear();
      fs.rmSync(path.join(paths.systemdDir, sliceName(id)), { force: true });
      must(sys.run, "systemctl", ["daemon-reload"]);
      await dropSpace(ctx, id, () => {
        refuseUnclear(paths, id);
        const more = [...appsOf(paths, id), ...leftFolders(paths).filter(({ space }) => space === id).map(({ name }) => name)];
        if (more.length > 0) throw new SpaceWorkError(`Ruang ini masih berisi ${list(more)}.`);
      });
    });
    sys.log("✓ Ruang beserta sambungannya dihapus.");
    sys.log("Record DNS yang tidak dibuat Shiplite, berkas cadangan di penyimpanan, repositori, dan GitHub App milik ruang ini tidak dihapus.");
    try {
      clear(); // a request that was being handled may have stored something since
    } catch (error) {
      hidden.sys.log(messageOf(error));
    }
    // One space less: the slice of the last one has other limits.
    await trySyncSpaceUnits(hidden);
  });
}
