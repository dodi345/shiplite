// @ts-check
// Moving an app to another space, with the databases that only it uses (moveRecords in lib/databases.js). The owner is
// `space` in app.json, written once, after every check and before the restart, so an interruption leaves the app in one
// space. app.json then also has `moving_from` until the end: the same move asked again finishes what was left. Only what
// Shiplite stores changes: no DNS record, repository, secret or backup is touched. The job log and the plan are read by
// people of both spaces: no other app, space or path in them. Only the refusal of a database that is shared names the other
// apps that use it, which are in the space that the app leaves.
import fs from "node:fs";
import { readBackupState, withBackupLock } from "./backup.js";
import { CloudflareError, createCloudflare } from "./cloudflare.js";
import { databasesOfApp, finishMove, moveRecords, readDatabases, settleMove } from "./databases.js";
import { isSwitching, switchingNow, usersOfRecord } from "./db-admin.js";
import { APP_LOCK_WAIT_MS, restartUnlocked, withAppLock } from "./deploy.js";
import { moveModes, movingModes } from "./dns-modes.js";
import { findZone, readDnsConfig } from "./dns.js";
import { DeployError } from "./errors.js";
import { hasGithub, withRepoToken } from "./github-admin.js";
import { GithubError, oneLine } from "./github.js";
import { LockBusyError, stillRuns } from "./lock.js";
import { PANEL_NAME } from "./panel.js";
import { AGENT_GROUP, appPaths, appsByRepo, hasAgentAccess, isRegistered, movingFrom, passOnSetup, readActiveManifest, readAppOrigin, readSetupRecord, writeMove } from "./registry.js";
import { moveConflicts } from "./space-domains.js";
import { stoppedUnits, thawApp } from "./space-freeze.js";
import { databaseSizes, fitsDisk, remeasureDisk, syncSpaceUnits, UnknownSizeError } from "./space-units.js";
import { inSpace, isEmptying, moveSource, readSpaces, spaceOf, spacePaths, withSpacesLock } from "./spaces.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./dns.js").DnsContext & import("./github-admin.js").GithubContext & { healthTimeoutMs?: number, stableMs?: number }} Context */
/** @typedef {import("./spaces.js").Route} Route */
/**
 * @typedef {object} MovePlan
 * @property {"kept" | "unlinked" | "none"} repo none = the app has no repository
 * @property {boolean} repoShared unlinked because other apps in the old space use it, so it cannot be linked in the new one
 * @property {{ domain: string, mode: "kept" | "manual" }[]} domains
 * @property {{ id: string, name: string, engine: import("./databases.js").Connection["engine"], bytes: number | null }[]} databases
 *   that move along; bytes null = unknown, or on a server of somebody else
 * @property {"kept-at-old" | "none"} backups of the app or of one of these databases
 * @property {boolean} diskOk false = the move is refused
 * @property {boolean} deployed
 * @property {string[]} notes the consequences in words, also written to the job log
 */

/** A refusal in words that the people of both spaces may read. */
class MoveError extends DeployError {}

/**
 * @param {PlatformPaths} paths
 * @param {string} app
 * @param {string} to
 * @param {boolean} [manager] allowed only because the space it leaves is frozen
 * @returns {Route}
 * @throws {DeployError} the app cannot go there
 */
export function checkRoute(paths, app, to, manager = false) {
  if (app === PANEL_NAME) throw new MoveError(`aplikasi "${PANEL_NAME}" tidak dapat dipindahkan`);
  const route = moveSource(paths, app, to);
  const target = readSpaces(paths).find((space) => space.id === to);
  if (target === undefined) throw new MoveError("ruang tidak ditemukan");
  if (route.from === to) throw new MoveError("aplikasi sudah berada di ruang itu");
  if (target.frozen) throw new MoveError("ruang tujuan sedang dibekukan");
  if (manager && !isEmptying(paths, route.from)) throw new MoveError("ruang asal tidak lagi dibekukan, jadi hanya anggota kedua ruang yang dapat memindahkan aplikasi ini");
  return route;
}

/**
 * What a job was allowed for, and where it reports the cause of a failure that its log must not have.
 * @typedef {{ from?: string, manager?: boolean, report?: (cause: string) => void }} Asked
 *   from: the space the app leaves; manager: that has to be a frozen one
 */

/** checkRoute for work that was asked for earlier. @param {PlatformPaths} paths @param {string} app @param {string} to @param {Asked} asked */
function checkAsked(paths, app, to, asked) {
  const route = checkRoute(paths, app, to, asked.manager);
  if (asked.from !== undefined && asked.from !== route.from) throw new MoveError(`aplikasi "${app}" belum terdaftar`);
  return route;
}

/** @param {PlatformPaths} paths of the target @param {import("./manifest.js").Manifest | null} manifest null = never deployed */
function checkDomains(paths, manifest) {
  const conflicts = manifest === null ? [] : moveConflicts(paths, manifest);
  if (conflicts.length > 0) throw new MoveError(conflicts.join("\n"));
}

/**
 * The error of one step as fixed text, without the path or answer it may contain.
 * @template T
 * @param {string} text
 * @param {() => T | Promise<T>} read
 * @returns {Promise<T>}
 */
async function orRefuse(text, read) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof UnknownSizeError) throw new MoveError(error.message);
    if (error instanceof DeployError || error instanceof CloudflareError) throw new MoveError(text);
    throw error;
  }
}

/**
 * Can the GitHub App of the target open this repository? A token for that repository alone is the answer.
 * @param {Context} target
 * @param {number} repo
 * @returns {Promise<boolean>}
 * @throws {DeployError} GitHub gave no answer
 */
async function opensRepo(target, repo) {
  const broken = "sambungan GitHub ruang tujuan rusak; putuskan lalu hubungkan lagi, kemudian coba lagi";
  if (!(await orRefuse(broken, () => hasGithub(target.paths)))) return false;
  try {
    await withRepoToken(target, repo, { metadata: "read" }, () => undefined);
    return true;
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
    // Other DeployErrors: the App is not installed.
    const answered = !(error instanceof GithubError) || error.status === 404 || ["unauthorized", "forbidden", "not_found", "suspended"].includes(error.code);
    if (answered) return false;
    throw new MoveError("GitHub tidak dapat memastikan apakah ruang tujuan boleh membuka repositori aplikasi ini; coba lagi nanti");
  }
}

/**
 * @param {Context} target
 * @param {string} from
 * @param {string[]} domains
 * @returns {Promise<MovePlan["domains"]>}
 */
async function domainModes(target, from, domains) {
  if (domains.length === 0) return [];
  const modeOf = await orRefuse("mode DNS di server ini tidak dapat dibaca; hubungi pengelola server", () => movingModes(target, from));
  const automatic = domains.some((domain) => modeOf(domain) !== "manual");
  const zones = await orRefuse("Cloudflare ruang tujuan tidak dapat diperiksa; periksa sambungannya, lalu coba lagi", async () => {
    const config = automatic ? readDnsConfig(target.paths) : null;
    return config === null ? null : (target.cloudflare ?? createCloudflare)(config.apiToken).listZones();
  });
  // Cloudflare leaves out what a token may not see, so this is about the token and not about the domains.
  if (zones?.length === 0) throw new MoveError("token Cloudflare ruang tujuan tidak melihat zona apa pun; periksa izin token, lalu coba lagi");
  return domains.map((domain) => ({ domain, mode: modeOf(domain) === "manual" || findZone(zones ?? [], domain) !== null ? "kept" : "manual" }));
}

/** Did this space manage DNS records? A broken file counts as yes. @param {PlatformPaths} paths */
function hadDns(paths) {
  try {
    return readDnsConfig(paths) !== null;
  } catch (error) {
    if (error instanceof DeployError) return true;
    throw error;
  }
}

/** The paths of the space the app leaves; null = that space is gone. @param {PlatformPaths} paths @param {string} from */
const sourcePaths = (paths, from) => (readSpaces(paths).some((space) => space.id === from) ? spacePaths(paths, from) : null);

/**
 * @param {Context} ctx
 * @param {string} app
 * @returns {boolean} the app may use the agent for every app of its space
 */
function usesAgent({ paths, sys }, app) {
  const access = hasAgentAccess(sys, appPaths(paths, app).user);
  if (access === null) throw new MoveError("izin memakai agent (agent-access) aplikasi ini tidak dapat diperiksa; hubungi pengelola server");
  return access;
}

/**
 * Take agent-access away: it was given for the apps of the old space, and it would hold for all of the new one.
 * @param {Context} ctx
 * @param {string} app
 * @param {(cause: string) => void} report
 */
function dropAgentAccess({ paths, sys }, app, report) {
  const { status, stderr } = sys.run("gpasswd", ["-d", appPaths(paths, app).user, AGENT_GROUP]);
  if (status === 0 || status === 3) return; // 3 = not a member any more
  report(`gpasswd: ${oneLine(stderr)}`);
  throw new MoveError("izin memakai agent (agent-access) aplikasi ini tidak dapat dicabut, jadi aplikasi tidak dipindahkan; hubungi pengelola server");
}

/**
 * Refuse to take databases along that something else uses too, or that somebody is working on. Asked by the plan, and again
 * while the list of the space is locked.
 * @param {Context} source in the space the app leaves
 * @param {string} app
 * @param {import("./databases.js").Database[]} databases that the app is linked to
 */
function checkDatabases(source, app, databases) {
  for (const database of databases) {
    const { name, pending, links } = database;
    if (pending !== null) {
      throw new MoveError(`database "${name}" ${stillRuns(pending.maker) ? "sedang dibuat atau dihapus; coba lagi setelah selesai" : "pernah gagal dibuat atau dihapus, jadi tidak dapat ikut pindah; hapus atau lupakan database itu di halaman Database ruang asal, lalu coba lagi"}`);
    }
    if (isSwitching(database)) throw new MoveError(switchingNow(database).message);
    const linked = links.map((link) => link.app).filter((other) => other !== app && isRegistered(source.paths, other));
    if (linked.length > 0) {
      throw new MoveError(`database "${name}" juga dipakai aplikasi ${[...new Set(linked)].sort().join(", ")}; pindahkan database itu ke aplikasi masing-masing atau lepas tautannya dahulu`);
    }
    // One that kept the values when it was unlinked would go on in a database of another space.
    const others = usersOfRecord(source, database).filter((other) => other !== app);
    if (others.length > 0) {
      throw new MoveError(`database "${name}" juga dipakai aplikasi ${others.join(", ")} tanpa tautan: penggunanya masih ada di variabel aplikasi itu, atau variabel itu tidak dapat dibaca. Hapus dahulu variabel itu, lalu coba lagi`);
    }
  }
}

/** Databases of the space that stay there although the app has their user in its variables. @param {Context} source @param {string} app */
const usedWithoutLink = (source, app) =>
  readDatabases(source.paths)
    .filter((database) => !database.links.some((link) => link.app === app) && usersOfRecord(source, database).includes(app))
    .map(({ name }) => name);

/**
 * What the plan says about databases.
 * @param {string[]} names of those that move along
 * @param {string[]} staying those that the app uses without a link
 * @param {boolean} hasBackups
 */
function databaseNotes(names, staying, hasBackups) {
  const notes = [];
  if (names.length > 0) {
    notes.push(
      `Database yang ikut pindah: ${names.join(", ")}. Isi, kata sandi, batas koneksi, pilihan cadangan, dan database sebelumnya yang masih disimpan tidak berubah. Jika namanya sudah dipakai di ruang tujuan, nama tampilannya diberi angka, misalnya "${names[0]}_2".`,
      `${hasBackups ? "Cadangan database yang sudah ada tetap di penyimpanan ruang asal dan tidak tampil di ruang mana pun sampai aplikasi ini dipindahkan kembali. " : ""}Cadangan pertama di ruang tujuan dibuat pada pencadangan malam berikutnya, jika penyimpanan cadangan ruang itu sudah diatur.`,
    );
  }
  if (staying.length > 0) {
    notes.push(`Database ini tidak ikut pindah, padahal variabel aplikasi masih berisi penggunanya: ${staying.join(", ")}. Aplikasi tetap dapat memakainya, dan database yang dipakainya tidak dapat dihapus di ruang asal selama variabel itu masih ada.`);
  }
  return notes;
}

/**
 * Every check of a move. Changes nothing, except the stored disk use of the target.
 * @param {Context} ctx
 * @param {string} app
 * @param {string} to
 * @param {Asked & { fresh: boolean }} opts fresh: measure the target too; not while a page waits
 * @returns {Promise<MovePlan & Route & { agent: boolean }>} agent: it has agent-access, which the move takes away
 * @throws {DeployError} refused, or something could not be checked
 */
async function checkMove(ctx, app, to, { fresh, ...asked }) {
  const route = checkAsked(ctx.paths, app, to, asked);
  const target = inSpace(ctx, to);
  const manifest = readActiveManifest(ctx.paths, app);
  const deployed = fs.lstatSync(appPaths(ctx.paths, app).current, { throwIfNoEntry: false }) !== undefined;
  if (deployed && manifest === null) throw new MoveError("deploy.json aplikasi ini tidak dapat dibaca, jadi domainnya tidak diketahui; deploy ulang aplikasinya, lalu coba lagi");
  const source = sourcePaths(ctx.paths, route.from);
  // Of an app that is there already they are in the target, and it passed the checks below.
  const here = route.resumed ? target.paths : (source ?? target.paths);
  const databases = await orRefuse(`daftar database ruang ${route.resumed ? "tujuan" : "asal"} tidak dapat dibaca; hubungi pengelola server`, async () => databasesOfApp(here, app));
  if (!route.resumed) {
    checkDatabases({ ...ctx, paths: here }, app, databases);
    await orRefuse("daftar database ruang tujuan tidak dapat dibaca; hubungi pengelola server", async () => readDatabases(target.paths));
    checkDomains(target.paths, manifest);
  }
  const { repo } = readAppOrigin(ctx.paths, app);
  // The apps of one repository are all in one space (checkRepoFree).
  const alone = repo !== null && (appsByRepo(ctx.paths).get(repo.id) ?? []).every((other) => other === app);
  const repoState = repo === null ? "none" : route.resumed || (alone && (await opensRepo(target, repo.id))) ? "kept" : "unlinked";
  const domains = await domainModes(target, route.from, manifest?.domains ?? []);
  const sizes = await databaseSizes(ctx, databases);
  const diskOk = route.resumed || (await orRefuse("pemakaian disk tidak dapat diukur; coba lagi nanti", () => fitsDisk(ctx, to, app, { fresh, databases: sizes })));
  const old = source === null ? null : readBackupState(source);
  const hasAppBackups = (old?.apps[app]?.lastSuccessAt ?? null) !== null;
  const hasDatabaseBackups = databases.some(({ id }) => (old?.databases?.[id]?.lastSuccessAt ?? null) !== null);
  const backups = hasAppBackups || hasDatabaseBackups ? "kept-at-old" : "none";

  const agent = usesAgent(ctx, app);

  const manual = domains.filter(({ mode }) => mode === "manual").map(({ domain }) => domain).join(", ");
  const notes = [
    "Data, variabel, riwayat, basis data, dan log aplikasi ikut pindah, dan dapat dilihat anggota ruang tujuan.",
    "Kunci deploy tetap berlaku, jadi workflow yang sudah ada tetap men-deploy aplikasi ini. Siapa pun yang memegang repositori lama atau kunci itu tetap dapat men-deploy aplikasi ini dan membaca datanya. Sebaiknya ganti kunci deploy setelah pindah.",
  ];
  if (agent) {
    notes.push(
      `Izin aplikasi ini untuk memakai agent (agent-access) dicabut, karena izin itu akan berlaku untuk semua aplikasi di ruang tujuan. Jika masih diperlukan setelah pindah, pengelola server dapat memberikannya lagi: sudo shiplite agent-access ${app}`,
    );
  }
  notes.push(...databaseNotes(databases.map(({ name }) => name), route.resumed || source === null ? [] : usedWithoutLink({ ...ctx, paths: source }, app), hasDatabaseBackups));
  if (!deployed) notes.push("Aplikasi ini belum pernah di-deploy, jadi domain yang sudah dipilih di panel tidak ikut; pilih lagi setelah pindah.");
  if (repoState === "unlinked" && !alone) {
    notes.push("Sambungan ke repositori GitHub dilepas, karena repositori itu dipakai aplikasi lain di ruang asal, dan satu repositori hanya untuk satu ruang. Isi dan secret di repositori tidak diubah, jadi deployment dari GitHub tetap berjalan.");
  } else if (repoState === "unlinked") {
    notes.push(
      `Sambungan ke repositori GitHub dilepas, karena GitHub App ruang tujuan tidak dapat membukanya. Isi dan secret di repositori tidak diubah. Untuk menghubungkannya lagi: hubungkan GitHub di ruang tujuan, izinkan repositori itu untuk GitHub App-nya, lalu pengelola server menjalankan: sudo shiplite github-link ${app} <pemilik/repo>`,
    );
  }
  if (manual !== "") {
    notes.push(`DNS menjadi manual, karena Cloudflare ruang tujuan tidak memuat zonanya: ${manual}`);
    if (source !== null && hadDns(source)) notes.push(`Record DNS yang sudah ada untuk ${manual} tetap ada di akun Cloudflare ruang asal; Shiplite tidak menghapus atau mengurusnya lagi.`);
  }
  if (hasAppBackups) notes.push("Cadangan lama tetap di penyimpanan ruang asal dan tidak tampil di ruang tujuan. Ruang tujuan memulai cadangannya sendiri.");
  const moving = databases.map(({ id, name, connection }) => ({ id, name, engine: connection.engine, bytes: sizes.bytes.get(id) ?? null }));
  return { ...route, repo: repoState, repoShared: repoState === "unlinked" && !alone, domains, databases: moving, backups, diskOk, deployed, notes, agent };
}

/**
 * What will change, shown before the user agrees.
 * @param {Context} ctx
 * @param {string} app
 * @param {string} to
 * @returns {Promise<MovePlan>}
 * @throws {DeployError} the move would be refused, for another reason than the disk
 */
export async function planMove(ctx, app, to) {
  const { repo, repoShared, domains, databases, backups, diskOk, deployed, notes } = await checkMove(ctx, app, to, { fresh: false });
  return { repo, repoShared, domains, databases, backups, diskOk, deployed, notes };
}

/**
 * Move an app and restart it once, in its new slice. Locks: the app, then the backups, then the list of spaces, then the
 * lists of databases of both spaces.
 * @param {Context} ctx without `space`: the app changes space in here
 * @param {string} app
 * @param {string} to
 * @param {Asked} [asked]
 * @returns {Promise<void>}
 * @throws {DeployError} without paths or names of others; the cause of anything unexpected goes to asked.report
 */
export async function moveApp(ctx, app, to, asked = {}) {
  const { paths, sys } = ctx;
  const { report = sys.log } = asked;
  // These name other apps and paths when something else on the server is broken.
  const quiet = { ...ctx, sys: { ...sys, log: () => {} } };
  /** The space the app left, once the new owner is written. @type {string | null} */
  let left = null;
  try {
    await withAppLock(ctx, app, "move", APP_LOCK_WAIT_MS, async () => {
      const plan = await checkMove(ctx, app, to, { ...asked, fresh: true });
      const target = inSpace(ctx, to);
      if (!plan.diskOk) throw new MoveError(`jatah disk ruang tujuan tidak cukup untuk aplikasi ini${plan.databases.length > 0 ? " beserta databasenya" : ""}`);
      for (const note of plan.notes) sys.log(note);
      // Out of a frozen space: its units do not start at boot, and its site is the page of a frozen space.
      const stopped = stoppedUnits(paths, plan.from, app);

      if (plan.resumed) left = plan.from;
      else {
        // A backup that is running copies the app to the storage of its old space.
        await withBackupLock(ctx, "move", APP_LOCK_WAIT_MS, () =>
          withSpacesLock(ctx, async () => {
            // Again: the checks and the locks took a while.
            checkAsked(paths, app, to, asked);
            checkDomains(target.paths, readActiveManifest(paths, app));
            const source = inSpace(ctx, plan.from);
            const renamed = await moveRecords(ctx, app, { from: plan.from, to }, (databases) => checkDatabases(source, app, databases), () => {
              if (usesAgent(ctx, app)) dropAgentAccess(ctx, app, report);
              const { repo } = readAppOrigin(paths, app);
              const setup = repo === null || plan.repo !== "unlinked" ? null : readSetupRecord(paths, app, repo.id);
              writeMove(paths, app, { from: plan.from, to, unlink: plan.repo === "unlinked" });
              if (repo !== null && setup !== null) passOnSetup(paths, repo, setup);
              left = plan.from;
            });
            for (const names of renamed) sys.log(`Database "${names.from}" bernama "${names.to}" di ruang tujuan, karena nama itu sudah dipakai di sana.`);
          }),
        );
      }
      // Now, and not after the restart: if that fails, the old space would keep the passwords until the move is repeated.
      await settleMove(ctx, app);
      await moveModes(target, plan.from, plan.domains.map(({ domain, mode }) => ({ domain, manual: mode === "manual" })));
      await syncSpaceUnits(quiet);
      if (stopped !== null) await thawApp(quiet, app, stopped);
      if (plan.deployed) await restartUnlocked({ ...target, name: app });
      await finishMove(ctx, app);
    });
    sys.log("✓ Aplikasi sudah berada di ruang tujuan.");
  } catch (error) {
    if (left === null && (error instanceof MoveError || error instanceof LockBusyError)) throw error;
    report(oneLine(error instanceof Error ? error.message : String(error)));
    throw new DeployError(
      left === null
        ? "aplikasi tidak dapat dipindahkan karena ada masalah di server; hubungi pengelola server"
        : "aplikasi sudah pindah, tetapi penyelesaiannya gagal; jalankan pemindahan sekali lagi",
    );
  } finally {
    if (left !== null) for (const id of [to, left]) await remeasureDisk(quiet, id); // the target first: what the source knew of the sizes
  }
}
