// @ts-check
// Another database or another password for a database of the list, with the variables of every app that uses it: after a
// restore, back to a previous database, and a new password. ctx.paths are always those of the space (inSpace). The order
// of the locks is at the top of lib/db-admin.js.
//
// The list decides. `switching` has what is coming; nobody else can start something like it, or remove the database, while
// its maker runs. Then, with the locks of all linked apps:
//   1. the list gets the new connection, `previous` the old one, and `switching.back` what was there before
//   2. the server gets the new password, and .env the new values
//   3. `back` goes, and the apps restart one by one
//   4. `switching` goes
// When an app fails, `back` is written again, all go back, and the list as the last one. So whenever this is cut off:
// before 1 no app was touched, and after it both databases are on the list, and finishSwitches gives all apps the one in
// `back` when that is there, or else the one that the list uses.
import fs from "node:fs";
import { agentLog, restartFailure, writeEnv } from "./agent.js";
import { readDatabases, sameConnection, sameDatabase, updateDatabases } from "./databases.js";
import { appsWith, isSwitching, messageOf, patched, readyIn, requireReady, serverOf, switchingNow, usersOf, withValues } from "./db-admin.js";
import { journalUsers, refuseOtherLogins, usersOnServer, usersText } from "./db-shared.js";
import { dropDatabase, isEmpty, newPassword, setConnectionLimit, setPassword } from "./db-sql.js";
import { variableValues } from "./db-variables.js";
import { APP_LOCK_WAIT_MS, restartUnlocked, withAppLock } from "./deploy.js";
import { DeployError } from "./errors.js";
import { thisProcess } from "./lock.js";
import { appPaths, isRegistered, readActiveManifest } from "./registry.js";
import { connectionSpace, knownFrozen, requireActive } from "./spaces.js";

/** @typedef {import("./agent.js").AgentContext} AgentContext */
/** @typedef {import("./databases.js").Connection} Connection */
/** @typedef {import("./databases.js").Context} Context */
/** @typedef {import("./databases.js").Database} Database */
/** @typedef {import("./databases.js").Switching} Switching */
/** @typedef {Database & { switching: Switching }} Claimed */
/** @typedef {NonNullable<Switching["back"]>} Back */

/** How long the database that was in use before is kept. */
export const KEEP_DAYS = 7;
const DAY_MS = 86_400_000;
/** A restore can take an hour; a deployment of an app that runs when it is done must not throw that away. */
const SWITCH_WAIT_MS = 600_000;
/** How often the linked apps may change while this waits for their locks. */
const TRIES = 5;

/** Only what belongs to a connection. @param {Connection} from @returns {Connection} */
const plain = ({ engine, host, port, database, user, password, tls, ca, options }) => ({ engine, host, port, database, user, password, tls, ca, options });

/** Does this process work on it? @param {Database} database @returns {database is Claimed} */
function isOurs(database) {
  const { pid, start } = thisProcess();
  const maker = database.switching?.maker;
  return maker?.pid === pid && maker.start === start;
}

/** @param {Database[]} list @param {string} id @returns {Claimed} */
function claimedIn(list, id) {
  const database = readyIn(list, id);
  if (!isOurs(database)) throw new DeployError(`pergantian database "${database.name}" sudah tidak dipegang proses ini`);
  return database;
}

/** Change a record only while this process works on it. @param {Context} ctx @param {string} id @param {(database: Claimed) => Partial<Database>} change */
const changeClaimed = (ctx, id, change) => updateDatabases(ctx, (list) => list.map((item) => (item.id === id && isOurs(item) ? { ...item, ...change(item) } : item)));

/** Leave it to whoever comes next: prepareSwitch, or pruneDatabases at night. @param {Context} ctx @param {string} id */
const giveBack = (ctx, id) => changeClaimed(ctx, id, ({ switching }) => ({ switching: { ...switching, maker: null } }));

/** @param {Database} database @param {Connection} connection */
const isPrevious = ({ previous }, connection) => previous.some((old) => sameDatabase(old.connection, connection));

// ---- Claiming -------------------------------------------------------------------------------

/**
 * May this database be restored, switched, or get a new password now? For the check before a job starts.
 * @param {Context} ctx
 * @param {string} id
 * @returns {Database}
 */
export function checkSwitch(ctx, id) {
  requireActive(ctx.paths, connectionSpace(ctx.paths));
  const database = requireReady(ctx, id);
  if (isSwitching(database)) throw switchingNow(database);
  return database;
}

/**
 * checkSwitch, and finish first what a process that is gone left. Takes locks of apps, so never inside createDatabase.
 * @param {AgentContext} ctx
 * @param {string} id
 * @returns {Promise<Database>}
 */
export async function prepareSwitch(ctx, id) {
  checkSwitch(ctx, id);
  await finishCutOff(ctx, id);
  const database = checkSwitch(ctx, id);
  if ((database.switching ?? null) !== null) throw new DeployError(`pergantian database "${database.name}" sebelumnya terputus dan belum dapat dirapikan; coba lagi nanti`);
  // Now, and not at the end of a restore of an hour.
  for (const app of linkedApps(ctx, database)) requireWritable(ctx, app);
  return database;
}

/** @param {Context} ctx @param {string} app */
function requireWritable(ctx, app) {
  const file = appPaths(ctx.paths, app).env;
  const probe = `${file}.probe-${process.pid}`;
  try {
    const isThere = readValues(ctx, app) !== null;
    try {
      // What writeEnv does: a new file beside it, in place of this one.
      fs.rmSync(probe, { force: true });
      fs.writeFileSync(probe, "", { mode: 0o600, flag: "wx" });
      if (isThere) fs.closeSync(fs.openSync(file, "r+"));
    } catch (error) {
      throw new DeployError(`.env aplikasi ${app} tidak dapat ditulis (${codeOf(error)})`);
    } finally {
      fs.rmSync(probe, { force: true });
    }
  } catch (error) {
    throw new DeployError(`${messageOf(error)}; tidak ada yang diganti`);
  }
}

/**
 * Write down what comes in place of the database or password in use, before it is made. Again by the same process: another
 * database instead (createDatabase, when the name was taken), or the same one, now made.
 * @param {Context} ctx
 * @param {string} id
 * @param {Connection} connection
 * @param {Switching["kind"]} kind
 * @param {{ made?: boolean }} [options] made: createDatabase is done, so whatever is in it from now on is ours to drop
 */
export async function claimSwitch(ctx, id, connection, kind, { made = false } = {}) {
  const active = () => requireActive(ctx.paths, connectionSpace(ctx.paths));
  active();
  await updateDatabases(ctx, (list) => {
    const database = readyIn(list, id);
    if ((database.switching ?? null) !== null && !isOurs(database)) throw switchingNow(database);
    if (kind === "password") {
      requireCreated(database);
      if (!sameDatabase(connection, database.connection)) throw new DeployError(`kata sandi baru ini bukan untuk database "${database.name}" yang sedang dipakai`);
    } else if (sameDatabase(connection, database.connection)) throw new DeployError(`database "${database.name}" sudah memakai database itu; pilih database lain`);
    if ((connection.engine === "postgres") !== (database.connection.engine === "postgres")) throw new DeployError(`jenis database baru harus sama dengan jenis database "${database.name}"`);
    return patched(list, id, { switching: { ...plain(connection), maker: thisProcess(), kind, made } });
  });
  try {
    // After the write: whoever freezes or removes the space now sees it.
    active();
  } catch (error) {
    await releaseSwitch(ctx, id, { drop: true });
    throw error;
  }
}

/** @param {Database} database */
export function requireCreated({ origin }) {
  if (origin !== "created") throw new DeployError("kata sandi hanya dapat diganti untuk database yang dibuat Shiplite di server ini; ganti kata sandi database lain di layanan asalnya");
}

/**
 * Give up what this process claimed. Never throws: the caller has an error to report. Never drops the database in use, a
 * previous one, or one that somebody else made. Does nothing when switchTo was done.
 * @param {Context} ctx
 * @param {string} id
 * @param {{ drop: boolean }} opts drop: the new database now; otherwise the next prepareSwitch or pruneDatabases does it
 */
export async function releaseSwitch(ctx, id, { drop }) {
  try {
    await release(ctx, id, drop);
  } catch (error) {
    ctx.sys.log(`! Pergantian database yang gagal belum dapat dirapikan: ${messageOf(error)}. Dicoba lagi setiap malam.`);
    // When this fails too, the claim ends with this process.
    await giveBack(ctx, id).catch(() => {});
  }
}

/** Which apps of the server may use a database made here, in words; null = none. @param {Context} ctx @param {Connection} connection */
function usedBy(ctx, connection) {
  const users = usersOnServer(ctx, connection);
  if (users.elsewhere.length > 0) journalUsers(ctx, connection, users.elsewhere);
  return usersText(users) || null;
}

/** @param {Context} ctx @param {string} id @param {boolean} drop */
async function release(ctx, id, drop) {
  const database = readDatabases(ctx.paths).find((item) => item.id === id);
  if (database === undefined || !isOurs(database)) return;
  const { name, origin, connection, switching } = database;
  // Not finished: the list or an app still uses it.
  if (switching.back !== undefined || sameConnection(connection, switching)) return giveBack(ctx, id);
  /** @type {Database["previous"]} */
  let left = [];
  if (switching.kind === "restore" && origin === "created" && !isPrevious(database, switching)) {
    if (!drop) return giveBack(ctx, id);
    // An app that was unlinked while it had the new values, and kept them. Only one that is made was ever given to an app.
    const users = switching.made ? usedBy(ctx, switching) : null;
    if (users !== null) {
      ctx.sys.log(`! Database ${switching.database} tidak dihapus: penggunanya masih ada di variabel ${users}, atau variabel itu tidak dapat dibaca.`);
      left = [{ connection: plain(switching), until: ctx.sys.now().toISOString() }];
    } else if (!dropDatabase(ctx, switching, { onlyEmpty: switching.made !== true })) {
      ctx.sys.log(`! Database ${switching.database} dibiarkan di server: tidak dapat dipastikan bahwa Shiplite yang membuatnya, atau akun lain juga memiliki hak atasnya.`);
      // Ours, so it stays on the list, as one whose time is over. It must not hold up the next restore.
      if (switching.made) left = [{ connection: plain(switching), until: ctx.sys.now().toISOString() }];
    } else ctx.sys.log(`Database baru ${switching.database} untuk "${name}" dihapus lagi.`);
  }
  await changeClaimed(ctx, id, ({ previous }) => ({ previous: [...left, ...previous], switching: null }));
}

// ---- Switching ------------------------------------------------------------------------------

/** The apps that get their variables from this database, in the order of their locks. @param {Context} ctx @param {Database} database */
const linkedApps = ({ paths }, { links }) => [...new Set(links.map(({ app }) => app))].filter((app) => isRegistered(paths, app)).sort();

/**
 * Hold the locks of all apps that are linked to this database.
 * @param {AgentContext} ctx
 * @param {string} id
 * @param {number} waitMs per app
 * @param {(apps: string[]) => Promise<boolean>} work false = the links or the limit changed before it did anything
 */
async function withLinkedApps(ctx, id, waitMs, work) {
  const linked = () => linkedApps(ctx, claimedIn(readDatabases(ctx.paths), id));
  const locked = { ...ctx, space: connectionSpace(ctx.paths) };
  for (let tries = TRIES; tries > 0; tries--) {
    const apps = linked();
    // One that is linked or unlinked during the wait had the lock of its app, but not of the others.
    const inside = async () => linked().join() === apps.join() && (await work(apps));
    const all = apps.reduceRight((/** @type {() => Promise<boolean>} */ inner, app) => () => withAppLock(locked, app, "env", waitMs, inner), inside);
    if (await all()) return;
  }
  throw new DeployError("aplikasi yang memakai database ini terus berubah; coba lagi nanti");
}

/** @param {Database} database @param {string} app @param {Connection} connection */
const valuesFor = ({ links }, app, connection) => variableValues(connection, links.filter((link) => link.app === app).flatMap(({ variables }) => variables));

/** @param {unknown} error */
const codeOf = (error) => /** @type {NodeJS.ErrnoException} */ (error)?.code ?? messageOf(error);

/** @param {Context} ctx @param {string} app @returns {string | null} .env; null = there is none */
function readValues({ paths }, app) {
  try {
    return fs.readFileSync(appPaths(paths, app).env, "utf8");
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    // Not "" as elsewhere: that would be written over it.
    throw new DeployError(`.env aplikasi ${app} tidak dapat dibaca (${codeOf(error)})`);
  }
}

/** @param {Context} ctx @param {string} app @param {string} text */
function writeValues(ctx, app, text) {
  if ((readValues(ctx, app) ?? "") === text) return;
  try {
    writeEnv(appPaths(ctx.paths, app).env, text);
  } catch (error) {
    throw new DeployError(`.env aplikasi ${app} tidak dapat ditulis (${codeOf(error)})`);
  }
}

/**
 * Let the list, the server and all linked apps use what this process claimed. When an app does not run with it, everything
 * is as it was, and this throws; the error also says what could not go back.
 * @param {AgentContext} ctx
 * @param {string} id
 * @param {{ what: string, actor?: string, keepDays?: number }} info what: for the journal
 */
async function change(ctx, id, { what, actor, keepDays = 0 }) {
  const { paths, sys } = ctx;
  agentLog(ctx, `${what} dimulai`, actor);
  await withLinkedApps(ctx, id, SWITCH_WAIT_MS, async (apps) => {
    requireActive(paths, connectionSpace(paths));
    const database = claimedIn(readDatabases(paths), id);
    const { origin, connection: old, connectionLimit, previous, switching } = database;
    const next = plain(switching);
    const isPassword = switching.kind === "password";
    if (!isPassword && origin === "created" && connectionLimit !== null) setConnectionLimit(ctx, next, connectionLimit);
    /** @type {Back} */
    const back = { connection: old, previous };
    const texts = new Map(apps.map((app) => [app, readValues(ctx, app) ?? ""]));
    let written = false;
    await updateDatabases(ctx, (list) => {
      const now = claimedIn(list, id);
      written = linkedApps(ctx, now).join() === apps.join() && now.connectionLimit === connectionLimit;
      if (!written) return list;
      const until = new Date(sys.now().getTime() + keepDays * DAY_MS).toISOString();
      // At the end: settle looks there.
      const kept = isPassword ? previous : [...previous.filter((item) => !sameDatabase(item.connection, next)), { connection: old, until }];
      return patched(list, id, { connection: next, previous: kept, switching: { ...now.switching, back } });
    });
    if (!written) return false;

    const undo = async (/** @type {string[]} */ restart) => {
      agentLog(ctx, `${what}: gagal, nilai lama dikembalikan`, actor);
      try {
        // First: whoever has to finish this may not go on to what just failed.
        if (restart.length > 0) await changeClaimed(ctx, id, (now) => ({ switching: { ...now.switching, back } }));
      } catch (error) {
        sys.log(`! Jalan kembali belum dapat dicatat: ${messageOf(error)}`);
      }
      const result = await goBack(ctx, id, back, { apps, restart, texts });
      const now = claimedOrLeft(ctx, id);
      const isForward = sameConnection(now.connection, now.switching) && now.switching.back === undefined;
      return { ...result, rest: unfinished(result, isPassword, isForward ? restart[0] : undefined) };
    };

    try {
      if (isPassword) setPassword(ctx, next, next.password);
      for (const [app, before] of texts) writeValues(ctx, app, withValues(before, valuesFor(database, app, next)));
      // From the first restart on an app may write to the new one, so a cut-off then goes on to it.
      await changeClaimed(ctx, id, ({ switching: { back: _back, ...rest } }) => ({ switching: rest }));
    } catch (error) {
      const { rest } = await undo([]);
      throw new DeployError(`${messageOf(error)}. ${rest || "Semua aplikasi tetap memakai nilai lama."}`);
    }

    /** @type {string[]} */
    const restarted = [];
    for (const app of apps) {
      // Never deployed: the first deployment uses the values.
      if (readActiveManifest(paths, app) === null) continue;
      try {
        await restartUnlocked({ ...ctx, name: app });
        restarted.push(app);
      } catch (error) {
        const reason = restartFailure(ctx, error);
        const result = await undo([app, ...restarted]);
        const { isKept, left, sick, rest } = result;
        if (isKept) throw new DeployError(`${app}: ${reason}. Aplikasi ini tidak sehat, dan nilai lama belum dapat dikembalikan. Daftar database memakai nilai yang baru. ${rest}`);
        const own = sick.get(app);
        const state = left.includes(app) ? "" : own === undefined ? ` Nilai lama dikembalikan, ${app} sehat lagi.` : ` Nilai lama dikembalikan, tetapi ${app} tetap tidak sehat: ${own}.`;
        const others = [...sick].filter(([other]) => other !== app).map(([other, why]) => `${other}: ${why}`);
        throw new DeployError(`${app}: ${reason}.${state}${others.length > 0 ? ` Aplikasi lain yang belum sehat setelah kembali: ${others.join("; ")}.` : ""}${rest && ` ${rest}`}`);
      }
    }
    return true;
  });
  await settle(ctx, id).catch((error) => {
    // Everything uses the new one already. finishSwitches does this again.
    sys.log(`! Pergantian database belum selesai dicatat: ${messageOf(error)}. Dicoba lagi setiap malam.`);
  });
  agentLog(ctx, `${what} selesai`, actor);
}

/**
 * @typedef {object} WentBack
 * @property {boolean} isKept the server did not take the old password, so the apps and the list keep the new one
 * @property {string[]} left apps of which .env still has the new values
 * @property {boolean} isStranded one of them may also run with them
 * @property {string[]} problems what could not be done; the claim then stays for whoever comes next
 * @property {Map<string, string>} sick apps that do not run with the old values, and why
 */

/**
 * What an error says about a way back that is not finished; "" = it is.
 * @param {Pick<WentBack, "problems" | "left" | "isStranded">} result
 * @param {boolean} isPassword
 * @param {string} [failed] the direction could not be written down, so the next one goes on to what this app does not run with
 */
function unfinished({ problems, left, isStranded }, isPassword, failed) {
  if (problems.length === 0) return "";
  const effect = isPassword ? "belum dapat masuk ke database" : "database baru tetap disimpan";
  const apps = left.length === 0 ? "" : isStranded ? ` Aplikasi itu masih memakai nilai yang baru, jadi ${effect}.` : " Aplikasi itu tetap berjalan dengan nilai lama sampai dimulai ulang.";
  const next =
    failed === undefined
      ? "Dicoba lagi setiap malam."
      : `Jalan kembali tidak dapat dicatat, dan daftar database masih memakai nilai yang baru, jadi perapian berikutnya memasang nilai yang baru di semua aplikasi, juga di ${failed} yang tidak sehat dengannya.`;
  return `Belum selesai: ${problems.join("; ")}.${apps} ${next}`;
}

/** The record as it is now, claimed or already given back. @param {Context} ctx @param {string} id @returns {Claimed} */
const claimedOrLeft = (ctx, id) => /** @type {Claimed} */ (readyIn(readDatabases(ctx.paths), id));

/**
 * Put back what was before: the password, every .env, restarts, and the list. One that fails does not stop the others. Never
 * throws for what it cannot do.
 * @param {AgentContext} ctx
 * @param {string} id
 * @param {Back} back
 * @param {{ apps: string[], restart: string[], texts?: Map<string, string> }} opts apps: locked by the caller; restart: those
 *   that may run with the new values, in this order; texts: .env as it was, without which only the variables go back
 * @returns {Promise<WentBack>}
 */
async function goBack(ctx, id, back, { apps, restart, texts = new Map() }) {
  const { connection: old } = back;
  const { sys } = ctx;
  const database = claimedIn(readDatabases(ctx.paths), id);
  const next = plain(database.switching);
  const isPassword = database.switching.kind === "password";
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const left = [];
  if (isPassword) {
    try {
      setPassword(ctx, old, old.password);
    } catch (error) {
      problems.push(`kata sandi lama belum dapat dipasang lagi (${messageOf(error)})`);
      // The apps that run follow the server. When none has restarted, the server most likely never took the new one.
      if (restart.length > 0) return { isKept: true, left, isStranded: false, problems, sick: new Map() };
    }
  }
  for (const app of apps) {
    try {
      writeValues(ctx, app, texts.get(app) ?? withValues(readValues(ctx, app) ?? "", valuesFor(database, app, old)));
    } catch (error) {
      left.push(app);
      problems.push(messageOf(error));
    }
  }
  const sick = await restartAll(ctx, restart.filter((app) => !left.includes(app)));
  const { back: _back, left: before, ...switching } = database.switching;
  const kept = left.length > 0 || isPassword ? null : keptAfterWayBack(ctx, database, back, before !== undefined);
  try {
    // With apps left, `back` keeps the new database from being dropped under them.
    const now = { ...switching, ...(left.length > 0 && { back, left }), ...(problems.length > 0 && { maker: null }) };
    await changeClaimed(ctx, id, () => ({ connection: old, previous: kept?.previous ?? back.previous, switching: now }));
    if (kept !== null) sys.log(`Database ${next.database} disimpan sampai ${kept.until.slice(0, 10)}: aplikasi mungkin sudah menulis ke dalamnya.`);
  } catch (error) {
    problems.push(`daftar database belum dapat dikembalikan (${messageOf(error)})`);
    // The direction once more, in case it is not written yet. When this fails too, the claim ends with this process.
    await changeClaimed(ctx, id, () => ({ switching: { ...switching, back, maker: null } })).catch(() => {});
  }
  if (isPassword) {
    const others = appsWith(ctx, next.password).filter((app) => !apps.includes(app));
    if (others.length > 0) sys.log(`! Aplikasi yang tidak tertaut ke database ini, tetapi masih memakai kata sandi baru yang dibatalkan di variabelnya (atau variabel itu tidak dapat dibaca): ${others.join(", ")}.`);
  }
  return { isKept: false, left, isStranded: left.some((app) => restart.includes(app)), problems, sick };
}

/**
 * The new database stays for a while when an app went on with it after the switch failed: one that could not go back at
 * first, or one that was unlinked and kept the values. In the same write as the list, so that nobody drops it in between.
 * @param {Context} ctx
 * @param {Claimed} database
 * @param {Back} back
 * @param {boolean} wasLeft
 * @returns {{ previous: Database["previous"], until: string } | null} null = nobody went on with it
 */
function keptAfterWayBack(ctx, database, { previous }, wasLeft) {
  const { origin, switching } = database;
  const isIt = (/** @type {Database["previous"][number]} */ old) => sameDatabase(old.connection, switching);
  const found = previous.find(isIt);
  // dropExpired asks for users itself.
  if (origin !== "created" || !(wasLeft || (found === undefined && usedBy(ctx, switching) !== null))) return null;
  const week = new Date(ctx.sys.now().getTime() + KEEP_DAYS * DAY_MS).toISOString();
  const until = found !== undefined && Date.parse(found.until) > Date.parse(week) ? found.until : week;
  return { previous: [...previous.filter((old) => !isIt(old)), { connection: plain(switching), until }], until };
}

/**
 * Restart apps of which the values were changed, as far as they were ever deployed.
 * @param {AgentContext} ctx
 * @param {string[]} apps locked by the caller
 * @returns {Promise<Map<string, string>>} those that do not run, and why
 */
async function restartAll(ctx, apps) {
  /** @type {Map<string, string>} */
  const sick = new Map();
  for (const app of apps) {
    if (readActiveManifest(ctx.paths, app) === null) continue;
    try {
      await restartUnlocked({ ...ctx, name: app });
    } catch (error) {
      sick.set(app, restartFailure(ctx, error));
    }
  }
  return sick;
}

/** All apps have it now. A database before it that holds nothing at all is not worth keeping. @param {Context} ctx @param {string} id */
async function settle(ctx, id) {
  const { name, origin, connection, links, previous, switching } = claimedIn(readDatabases(ctx.paths), id);
  if (switching.kind === "password") {
    ctx.sys.log(`✓ Kata sandi database "${name}" diganti.`);
    await changeClaimed(ctx, id, () => ({ switching: null }));
    const others = usersOf(ctx, connection).filter((app) => !links.some((link) => link.app === app));
    if (others.length > 0) ctx.sys.log(`! Aplikasi yang tidak tertaut ke database ini, tetapi masih memakai penggunanya dengan kata sandi lama di variabelnya (atau variabel itu tidak dapat dibaca): ${others.join(", ")}.`);
    return;
  }
  const last = previous.at(-1);
  const isGone = last !== undefined && origin === "created" && dropUnused(ctx, last.connection);
  await changeClaimed(ctx, id, (now) => ({ switching: null, ...(isGone && { previous: now.previous.filter((item) => !sameDatabase(item.connection, last.connection)) }) }));
  ctx.sys.log(`✓ Database "${name}" sekarang memakai ${connection.database}.`);
  if (last === undefined) return;
  const { database } = last.connection;
  ctx.sys.log(isGone ? `Database sebelumnya, ${database}, tidak berisi tabel, jadi dihapus.` : `Database sebelumnya, ${database}, dapat dipakai kembali sampai ${last.until.slice(0, 10)}.`);
}

/** @param {Context} ctx @param {Connection} connection made here @returns {boolean} it is gone */
function dropUnused(ctx, connection) {
  try {
    return usedBy(ctx, connection) === null && isEmpty(ctx, connection) && dropDatabase(ctx, connection, { onlyEmpty: true });
  } catch (error) {
    ctx.sys.log(`! Isi database sebelumnya, ${connection.database}, tidak dapat diperiksa, jadi database itu disimpan: ${messageOf(error)}`);
    return false;
  }
}

/**
 * Let all apps of a database use another one, which the caller made, claimed, and filled. When one app does not run with
 * it, all have the old one again and this throws; the caller then calls releaseSwitch.
 * @param {AgentContext} ctx
 * @param {string} id
 * @param {Connection} next
 * @param {{ keepDays: number, actor?: string, what: string }} opts keepDays: how long the old one is kept; what: for the journal
 */
export async function switchTo(ctx, id, next, { keepDays, actor, what }) {
  const { origin, switching } = claimedIn(readDatabases(ctx.paths), id);
  if (switching.kind !== "restore" || !sameConnection(switching, next)) throw new DeployError("database baru ini belum dicatat; tidak ada yang diganti");
  // Without it a restore that is cut off would leave the new database behind.
  if (origin === "created" && !switching.made) throw new DeployError("database baru ini belum dicatat sebagai selesai dibuat; tidak ada yang diganti");
  await change(ctx, id, { what, actor, keepDays });
}

/**
 * The previous database that is meant.
 * @param {Context} ctx
 * @param {Database} record
 * @param {string} database its real name, which two on different servers can share
 * @param {string} [until] of its entry, exactly: then that one and no other
 */
export function findPrevious(ctx, { name, previous }, database, until) {
  // One whose time is over may be dropped in part already.
  const found = previous.filter((old) => old.connection.database === database && Date.parse(old.until) > ctx.sys.now().getTime() && (until === undefined || old.until === until));
  const [first] = found;
  if (first === undefined) {
    throw new DeployError(`database "${name}" tidak memiliki database sebelumnya dengan ${until === undefined ? "nama itu" : "nama dan masa simpan itu"}; masa simpannya mungkin sudah habis`);
  }
  if (found.length > 1) {
    const all = found.map((old) => `${serverOf(old.connection)} (disimpan sampai ${old.until})`).join(", ");
    throw new DeployError(`ada beberapa database sebelumnya bernama "${database}": ${all}; pilih salah satunya`);
  }
  return first;
}

/**
 * Back to a database that was in use before; the one in use now becomes a previous one.
 * @param {AgentContext} ctx
 * @param {string} id
 * @param {string} database its real name
 * @param {{ actor?: string, until?: string }} [opts] until: as in findPrevious
 */
export async function usePrevious(ctx, id, database, { actor, until } = {}) {
  const record = await prepareSwitch(ctx, id);
  const { name } = record;
  const found = findPrevious(ctx, record, database, until);
  await claimSwitch(ctx, id, found.connection, "restore", { made: true });
  try {
    await switchTo(ctx, id, found.connection, { keepDays: KEEP_DAYS, actor, what: `db-switch ${name} (${id}) ${found.connection.database}` });
  } catch (error) {
    await releaseSwitch(ctx, id, { drop: false });
    throw error;
  }
}

/**
 * A new password for the database in use, on the server and in all apps.
 * @param {AgentContext} ctx
 * @param {string} id
 * @param {{ actor?: string }} [opts]
 */
export async function resetPassword(ctx, id, { actor } = {}) {
  requireCreated(checkSwitch(ctx, id));
  const { name, connection } = await prepareSwitch(ctx, id);
  // Now, because afterwards nobody knows the old password any more. Those of this space are named by settle.
  const { elsewhere } = usersOnServer(ctx, connection);
  await claimSwitch(ctx, id, { ...connection, password: newPassword(connection.engine) }, "password");
  try {
    await change(ctx, id, { what: `db-password ${name} (${id})`, actor });
  } catch (error) {
    await releaseSwitch(ctx, id, { drop: false });
    throw error;
  }
  if (elsewhere.length === 0) return;
  journalUsers(ctx, connection, elsewhere);
  ctx.sys.log("! Aplikasi lain di server ini, yang tidak berada di ruang ini, masih memakai database ini dengan kata sandi lama di variabelnya, atau variabel itu tidak dapat dibaca. Pengelola server dapat memeriksanya.");
}

// ---- What was cut off, and what is over -----------------------------------------------------

/**
 * Finish what a process that is gone left for one database. Before the list used it: the new database goes. On the way back:
 * that is finished. Otherwise all apps get what the list has, also with a restart, because which of them had one is not
 * known; not back to the old one, as an app may have written to the new one since.
 * @param {AgentContext} ctx
 * @param {string} id
 * @throws {DeployError} not finished; it says what is left, and the claim is given back
 */
async function finishCutOff(ctx, id) {
  /** @type {Database | undefined} */
  let found;
  await updateDatabases(ctx, (list) =>
    list.map((item) => {
      if (item.id !== id || item.pending !== null || !item.switching || isSwitching(item)) return item;
      found = { ...item, switching: { ...item.switching, maker: thisProcess() } };
      return found;
    }),
  );
  if (found === undefined) return;
  const { name, connection, previous, switching } = /** @type {Claimed} */ (found);
  const { back } = switching;
  try {
    if (back !== undefined) await finishBack(ctx, id, back, switching);
    else if (sameConnection(connection, switching)) {
      await finishForward(ctx, id, connection, switching);
      return;
    } else if (switching.kind === "password") setPassword(ctx, connection, connection.password);
    await release(ctx, id, true);
    // dropPrevious claims in the same way, and dropExpired says itself what became of it.
    const isExpired = previous.some((old) => sameDatabase(old.connection, switching) && Date.parse(old.until) <= ctx.sys.now().getTime());
    if (back !== undefined || !isExpired) ctx.sys.log(`Pergantian database "${name}" yang terputus dibatalkan; aplikasi tetap memakai ${(back?.connection ?? connection).database}.`);
  } catch (error) {
    await giveBack(ctx, id).catch(() => {});
    throw error;
  }
}

/**
 * The apps that still have to get their values, inside their locks, and those of them that may restart.
 * @param {AgentContext} ctx
 * @param {string} id
 * @param {string[] | undefined} left
 * @param {(apps: string[], restart: string[]) => Promise<void>} work
 */
const withAppsLeft = (ctx, id, left, work) =>
  withLinkedApps(ctx, id, APP_LOCK_WAIT_MS, async (linked) => {
    const apps = left === undefined ? linked : linked.filter((app) => left.includes(app));
    const frozen = apps.filter((app) => knownFrozen(ctx.paths, app));
    for (const app of frozen) (await import("./jobs.js")).requireNotRemoving(ctx, app);
    await work(
      apps,
      apps.filter((app) => !frozen.includes(app)),
    );
    return true;
  });

/** @param {AgentContext} ctx @param {Map<string, string>} sick */
function logSick(ctx, sick) {
  for (const [app, why] of sick) ctx.sys.log(`! Setelah pergantian database yang terputus, aplikasi ${app} belum sehat: ${why}`);
}

/** @param {AgentContext} ctx @param {string} id @param {Back} back @param {Switching} switching */
const finishBack = (ctx, id, back, { kind, left }) =>
  withAppsLeft(ctx, id, left, async (apps, restart) => {
    const result = await goBack(ctx, id, back, { apps, restart });
    logSick(ctx, result.sick);
    if (result.problems.length > 0) throw new DeployError(unfinished(result, kind === "password"));
  });

/** @param {AgentContext} ctx @param {string} id @param {Connection} connection @param {Switching} switching */
async function finishForward(ctx, id, connection, { kind, left }) {
  await withAppsLeft(ctx, id, left, async (apps, restart) => {
    const database = claimedIn(readDatabases(ctx.paths), id);
    if (kind === "password") setPassword(ctx, connection, connection.password);
    /** @type {Map<string, string>} */
    const failed = new Map();
    for (const app of apps) {
      try {
        writeValues(ctx, app, withValues(readValues(ctx, app) ?? "", valuesFor(database, app, connection)));
      } catch (error) {
        failed.set(app, messageOf(error));
      }
    }
    logSick(ctx, await restartAll(ctx, restart.filter((app) => !failed.has(app))));
    if (failed.size === 0) return;
    await changeClaimed(ctx, id, (now) => ({ switching: { ...now.switching, left: [...failed.keys()] } }));
    throw new DeployError(`${[...failed.values()].join("; ")}. Aplikasi itu masih memakai nilai yang lama; yang lain sudah memakai nilai yang baru.`);
  });
  await settle(ctx, id);
}

/** Finish what was cut off in this space. @param {AgentContext} ctx */
export async function finishSwitches(ctx) {
  for (const { id, name, switching = null } of readDatabases(ctx.paths)) {
    if (switching === null) continue;
    try {
      await finishCutOff(ctx, id);
    } catch (error) {
      ctx.sys.log(`! Pergantian database "${name}" yang terputus belum dapat diselesaikan: ${messageOf(error)}`);
    }
  }
}

/** Drop the previous databases of this space whose time is over; of a connected one only the connection is forgotten. @param {Context} ctx */
export async function dropExpired(ctx) {
  const now = ctx.sys.now().getTime();
  for (const database of readDatabases(ctx.paths)) {
    for (const { connection, until } of database.previous.filter((old) => Date.parse(old.until) <= now)) {
      try {
        await dropPrevious(ctx, database, connection, until);
      } catch (error) {
        ctx.sys.log(`! Database sebelumnya dari "${database.name}", ${connection.database}, belum dapat dihapus: ${messageOf(error)}`);
      }
    }
  }
}

/**
 * @param {Context} ctx
 * @param {Database} database
 * @param {Connection} connection
 * @param {string} until
 */
async function dropPrevious(ctx, { id, name, origin }, connection, until) {
  const { sys } = ctx;
  const isIt = (/** @type {Database["previous"][number]} */ old) => old.until === until && sameDatabase(old.connection, connection);
  const without = (/** @type {Database} */ { previous }) => previous.filter((old) => !isIt(old));
  const users = origin === "created" ? usedBy(ctx, connection) : null;
  if (users !== null) {
    sys.log(`! Database sebelumnya dari "${name}", ${connection.database}, tidak dihapus: masih ada di variabel ${users}, atau variabel itu tidak dapat dibaca.`);
    return;
  }
  if (origin === "created") await refuseOtherLogins(ctx, id, [connection]);
  let isClaimed = false;
  await updateDatabases(ctx, (list) =>
    list.map((item) => {
      // By now it can be in use again, or in the hands of another process.
      if (item.id !== id || item.pending !== null || (item.switching ?? null) !== null || !item.previous.some(isIt) || sameDatabase(item.connection, connection)) return item;
      if (origin !== "created") return { ...item, previous: without(item) };
      isClaimed = true;
      return { ...item, switching: { ...plain(connection), maker: thisProcess(), kind: /** @type {const} */ ("restore"), made: true } };
    }),
  );
  if (!isClaimed) return;
  let isGone = false;
  try {
    isGone = dropDatabase(ctx, connection);
  } catch (error) {
    await changeClaimed(ctx, id, () => ({ switching: null })).catch(() => {});
    throw error;
  }
  await changeClaimed(ctx, id, (item) => ({ switching: null, ...(isGone && { previous: without(item) }) }));
  sys.log(isGone ? `Database sebelumnya dari "${name}", ${connection.database}, dihapus karena masa simpannya habis.` : `! Database sebelumnya dari "${name}", ${connection.database}, tidak dapat dihapus.`);
}
